require('dotenv').config();
const express = require('express');
const crypto = require('crypto');
const QRCode = require('qrcode');

const {
  PORT = 3000,
  SIGILOPAY_PUBLIC_KEY,
  SIGILOPAY_SECRET_KEY,
  SIGILOPAY_BASE_URL = 'https://app.sigilopay.com.br/api/v1',
  SIGILOPAY_WEBHOOK_TOKEN,
  UTMIFY_API_TOKEN,
  UTMIFY_BASE_URL = 'https://api.utmify.com.br',
  PUBLIC_BASE_URL = `http://localhost:${PORT}`
} = process.env;

if (!SIGILOPAY_PUBLIC_KEY || !SIGILOPAY_SECRET_KEY || !UTMIFY_API_TOKEN) {
  console.error('Faltam variáveis de ambiente. Confira o arquivo .env (veja .env.example).');
  process.exit(1);
}

// O firewall da SigiloPay bloqueia requisições cujo corpo contenha uma URL "localhost"
// (proteção padrão contra SSRF). Em desenvolvimento local isso não seria um webhook alcançável
// de qualquer forma, então só mandamos callbackUrl/thankYouPage quando temos uma URL pública real.
const HAS_PUBLIC_URL = !/localhost|127\.0\.0\.1/.test(PUBLIC_BASE_URL);

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

// Guarda os pedidos em memória (reinicia se o servidor reiniciar — ok para um projeto desse porte).
// Pedidos Pix ficam indexados pelo transactionId da SigiloPay; pedidos de cartão (checkout hospedado)
// não têm transactionId até o cliente terminar o pagamento na página deles, então também indexamos
// pelo offerCode (devolvido na criação e reenviado no webhook) pra conseguir casar os dois depois.
const orders = new Map();
const ordersByOfferCode = new Map();

// A SigiloPay bloqueia polling repetido no status da transação (ver docs: "Polling bloqueado")
// — o fluxo esperado é webhook como fonte principal, com consulta ao vivo só como reserva ocasional.
const LIVE_CHECK_MIN_INTERVAL_MS = 20000;

function centavos(v) {
  return Math.round(v * 100);
}

function sigilopayHeaders() {
  return {
    'x-public-key': SIGILOPAY_PUBLIC_KEY,
    'x-secret-key': SIGILOPAY_SECRET_KEY,
    'Content-Type': 'application/json'
  };
}

async function sigilopayCreatePix(identifier, amount, client) {
  const body = { identifier, amount, client };
  if (HAS_PUBLIC_URL) body.callbackUrl = `${PUBLIC_BASE_URL}/api/webhooks/sigilopay`;
  const res = await fetch(`${SIGILOPAY_BASE_URL}/gateway/pix/receive`, {
    method: 'POST',
    headers: sigilopayHeaders(),
    body: JSON.stringify(body)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`SigiloPay create pix falhou (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function sigilopayGetTransaction(id) {
  const res = await fetch(`${SIGILOPAY_BASE_URL}/gateway/transactions?id=${encodeURIComponent(id)}`, {
    headers: sigilopayHeaders()
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`SigiloPay consulta de transação falhou (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function sigilopayCreateCheckout({ product, customer }) {
  const settings = { paymentMethods: ['CREDIT_CARD'], acceptedDocs: ['CPF'], askForAddress: false };
  if (HAS_PUBLIC_URL) settings.thankYouPage = `${PUBLIC_BASE_URL}/?pagamento=confirmando`;
  const res = await fetch(`${SIGILOPAY_BASE_URL}/gateway/checkout`, {
    method: 'POST',
    headers: sigilopayHeaders(),
    body: JSON.stringify({ product, settings, customer })
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`SigiloPay checkout falhou (${res.status}): ${JSON.stringify(data)}`);
  }
  return data;
}

async function utmifyReportOrder(order) {
  const res = await fetch(`${UTMIFY_BASE_URL}/api-credentials/orders`, {
    method: 'POST',
    headers: { 'x-api-token': UTMIFY_API_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(order)
  });
  const text = await res.text();
  if (!res.ok) {
    console.error('UTMify recusou o pedido:', res.status, text);
  }
  return { ok: res.ok, status: res.status, body: text };
}

function nowUtmifyDate(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

const UTMIFY_PAYMENT_METHODS = { pix: 'pix', card: 'credit_card' };

function buildUtmifyOrder(record, status) {
  const { id, flight, passenger, pricing, createdAt, paymentMethod } = record;
  return {
    orderId: id,
    platform: 'AzulPassagens',
    paymentMethod: UTMIFY_PAYMENT_METHODS[paymentMethod] || 'pix',
    status,
    createdAt: nowUtmifyDate(createdAt),
    approvedDate: status === 'paid' ? nowUtmifyDate(new Date()) : null,
    refundedAt: null,
    customer: {
      name: passenger.name,
      email: passenger.email,
      phone: (passenger.phone || '').replace(/\D/g, ''),
      document: (passenger.cpf || '').replace(/\D/g, ''),
      country: 'BR'
    },
    products: [{
      id: flight.flightNum,
      name: `Passagem aérea ${flight.origin} → ${flight.destination}`,
      planId: null,
      planName: null,
      quantity: 1,
      priceInCents: centavos(pricing.total)
    }],
    trackingParameters: {
      src: null,
      sck: null,
      utm_source: null,
      utm_campaign: null,
      utm_medium: null,
      utm_content: null,
      utm_term: null,
      ...(pricing.tracking || {})
    },
    commission: {
      totalPriceInCents: centavos(pricing.total),
      gatewayFeeInCents: centavos(pricing.taxAmount || 0),
      userCommissionInCents: centavos(pricing.total - (pricing.taxAmount || 0))
    }
  };
}

app.post('/api/checkout/pix', async (req, res) => {
  try {
    const { flight, passenger, pricing } = req.body || {};
    if (!flight || !passenger || !pricing || !pricing.total) {
      return res.status(400).json({ error: 'Dados incompletos.' });
    }

    const identifier = crypto.randomUUID();
    const client = {
      name: passenger.name,
      email: passenger.email,
      phone: passenger.phone,
      document: passenger.cpf
    };
    const pix = await sigilopayCreatePix(identifier, pricing.total, client);

    let qrCodeBase64 = '';
    if (pix.pix && pix.pix.code) {
      try {
        const dataUrl = await QRCode.toDataURL(pix.pix.code, { margin: 1, width: 320 });
        qrCodeBase64 = dataUrl.split(',')[1] || '';
      } catch (err) {
        console.error('Falha ao gerar imagem do QR Code Pix:', err.message);
      }
    }

    const record = {
      id: pix.transactionId,
      status: pix.status === 'COMPLETED' ? 'paid' : 'pending',
      paymentMethod: 'pix',
      flight,
      passenger,
      pricing: { ...pricing, taxAmount: pix.fee },
      createdAt: new Date(),
      lastLiveCheck: 0
    };
    orders.set(pix.transactionId, record);

    utmifyReportOrder(buildUtmifyOrder(record, 'waiting_payment')).catch(err => {
      console.error('Falha ao reportar venda pendente pra UTMify:', err.message);
    });

    res.json({
      id: pix.transactionId,
      status: record.status,
      qrCodeText: pix.pix ? pix.pix.code : '',
      qrCodeBase64
    });
  } catch (err) {
    console.error('Erro ao criar cobrança Pix:', err);
    res.status(502).json({ error: 'Não foi possível gerar a cobrança Pix agora.' });
  }
});

app.post('/api/checkout/card', async (req, res) => {
  try {
    const { flight, passenger, pricing } = req.body || {};
    if (!flight || !passenger || !pricing || !pricing.total) {
      return res.status(400).json({ error: 'Dados incompletos.' });
    }

    const externalId = crypto.randomUUID();
    const checkout = await sigilopayCreateCheckout({
      product: {
        name: `Passagem aérea ${flight.origin} → ${flight.destination}`,
        externalId,
        offer: {
          name: 'Passagem aérea',
          price: pricing.total,
          offerType: 'NATIONAL',
          currency: 'all',
          lang: 'pt-BR'
        }
      },
      customer: {
        name: passenger.name,
        email: passenger.email,
        phone: passenger.phone,
        document: passenger.cpf
      }
    });

    const record = {
      id: externalId,
      status: 'pending',
      paymentMethod: 'card',
      flight,
      passenger,
      pricing,
      createdAt: new Date(),
      lastLiveCheck: 0
    };
    orders.set(externalId, record);
    if (checkout.offerCode) ordersByOfferCode.set(checkout.offerCode, record);

    utmifyReportOrder(buildUtmifyOrder(record, 'waiting_payment')).catch(err => {
      console.error('Falha ao reportar venda pendente (cartão) pra UTMify:', err.message);
    });

    res.json({ checkoutUrl: checkout.checkoutUrl });
  } catch (err) {
    console.error('Erro ao criar checkout de cartão:', err);
    res.status(502).json({ error: 'Não foi possível iniciar o pagamento com cartão agora. O processamento de cartão pode ainda não estar habilitado nessa conta SigiloPay — confirme com o suporte deles.' });
  }
});

async function finalizeOrderAsPaid(id) {
  const record = orders.get(id);
  if (!record || record.status === 'paid') return;
  record.status = 'paid';
  const result = await utmifyReportOrder(buildUtmifyOrder(record, 'paid'));
  if (!result.ok) console.error('Falha ao reportar venda aprovada pra UTMify:', result.status, result.body);
}

app.get('/api/checkout/pix/:id/status', async (req, res) => {
  const { id } = req.params;
  const record = orders.get(id);
  if (!record) return res.status(404).json({ error: 'Pedido não encontrado.' });

  // O webhook (finalizeOrderAsPaid) é a fonte principal de atualização de status.
  // Só consultamos a SigiloPay ao vivo de vez em quando, como reserva caso o webhook atrase/falhe.
  const now = Date.now();
  if (record.status !== 'paid' && now - record.lastLiveCheck >= LIVE_CHECK_MIN_INTERVAL_MS) {
    record.lastLiveCheck = now;
    try {
      const fresh = await sigilopayGetTransaction(id);
      if (fresh.status === 'COMPLETED') await finalizeOrderAsPaid(id);
    } catch (err) {
      console.error('Falha ao consultar status na SigiloPay:', err.message);
    }
  }

  res.json({ status: orders.get(id).status });
});

app.post('/api/webhooks/sigilopay', async (req, res) => {
  console.log('Webhook SigiloPay recebido:', JSON.stringify(req.body));

  if (SIGILOPAY_WEBHOOK_TOKEN && req.body && req.body.token !== SIGILOPAY_WEBHOOK_TOKEN) {
    console.error('Webhook SigiloPay com token inválido, ignorando.');
    return res.sendStatus(200);
  }

  const event = req.body && req.body.event;
  const transaction = req.body && req.body.transaction;
  const offerCode = req.body && req.body.offerCode;

  if (event === 'TRANSACTION_PAID' && transaction) {
    // Pedidos Pix já existem no mapa pelo transactionId. Pedidos de cartão (checkout hospedado)
    // só ganham transactionId agora — casamos pelo offerCode que devolvemos na criação do checkout.
    let record = orders.get(transaction.id) || (transaction.identifier && orders.get(transaction.identifier));
    if (!record && offerCode) record = ordersByOfferCode.get(offerCode);
    if (record) {
      try {
        await finalizeOrderAsPaid(record.id);
      } catch (err) {
        console.error('Falha ao processar webhook da SigiloPay:', err.message);
      }
    } else {
      console.error('Webhook SigiloPay: pedido não encontrado pra transação', transaction.id, 'offerCode', offerCode);
    }
  }

  res.sendStatus(200);
});

if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    console.log(`Servidor rodando em ${PUBLIC_BASE_URL}`);
  });
}

module.exports = app;
