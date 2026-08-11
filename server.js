require('dotenv').config();
const express = require('express');
const path = require('path');

const {
  PORT = 3000,
  EVOPAY_API_KEY,
  EVOPAY_BASE_URL = 'https://pix.evopay.cash',
  UTMIFY_API_TOKEN,
  UTMIFY_BASE_URL = 'https://api.utmify.com.br',
  PUBLIC_BASE_URL = `http://localhost:${PORT}`
} = process.env;

if (!EVOPAY_API_KEY || !UTMIFY_API_TOKEN) {
  console.error('Faltam variáveis de ambiente. Confira o arquivo .env (veja .env.example).');
  process.exit(1);
}

const app = express();
app.use(express.json());
app.use(express.static(__dirname));

// Guarda os pedidos em memória (reinicia se o servidor reiniciar — ok para um projeto desse porte).
const orders = new Map();

// A EvoPay/SigiloPay bloqueia polling repetido no status da transação (ver docs: "Polling bloqueado")
// — o fluxo esperado é webhook como fonte principal, com consulta ao vivo só como reserva ocasional.
const LIVE_CHECK_MIN_INTERVAL_MS = 20000;

function centavos(v) {
  return Math.round(v * 100);
}

async function evopayCreatePix(amount) {
  const res = await fetch(`${EVOPAY_BASE_URL}/v1/pix`, {
    method: 'POST',
    headers: { 'API-Key': EVOPAY_API_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount,
      callbackUrl: `${PUBLIC_BASE_URL}/api/webhooks/evopay`
    })
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`EvoPay create pix falhou (${res.status}): ${text}`);
  }
  return res.json();
}

async function evopayGetPix(id) {
  const res = await fetch(`${EVOPAY_BASE_URL}/v1/pix?id=${encodeURIComponent(id)}`, {
    headers: { 'API-Key': EVOPAY_API_KEY }
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`EvoPay consulta pix falhou (${res.status}): ${text}`);
  }
  return res.json();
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

function buildUtmifyOrder(record, status) {
  const { id, flight, passenger, pricing, createdAt } = record;
  return {
    orderId: id,
    platform: 'AzulPassagens',
    paymentMethod: 'pix',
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

    const pix = await evopayCreatePix(pricing.total);

    const record = {
      id: pix.id,
      status: 'pending',
      flight,
      passenger,
      pricing: { ...pricing, taxAmount: pix.taxAmount },
      createdAt: new Date(),
      lastLiveCheck: 0
    };
    orders.set(pix.id, record);

    utmifyReportOrder(buildUtmifyOrder(record, 'waiting_payment')).catch(err => {
      console.error('Falha ao reportar venda pendente pra UTMify:', err.message);
    });

    res.json({
      id: pix.id,
      status: pix.status,
      amount: pix.amount,
      qrCodeText: pix.qrCodeText,
      qrCodeBase64: pix.qrCodeBase64
    });
  } catch (err) {
    console.error('Erro ao criar cobrança Pix:', err);
    res.status(502).json({ error: 'Não foi possível gerar a cobrança Pix agora.' });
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
  // Só consultamos a EvoPay ao vivo de vez em quando, como reserva caso o webhook atrase/falhe.
  const now = Date.now();
  if (record.status !== 'paid' && now - record.lastLiveCheck >= LIVE_CHECK_MIN_INTERVAL_MS) {
    record.lastLiveCheck = now;
    try {
      const fresh = await evopayGetPix(id);
      const paid = fresh.status && fresh.status.toUpperCase() !== 'PENDING';
      if (paid) await finalizeOrderAsPaid(id);
    } catch (err) {
      console.error('Falha ao consultar status na EvoPay:', err.message);
    }
  }

  res.json({ status: orders.get(id).status });
});

app.post('/api/webhooks/evopay', async (req, res) => {
  console.log('Webhook EvoPay recebido:', JSON.stringify(req.body));
  const id = req.body && (req.body.id || req.body.transactionId);
  const statusRaw = req.body && req.body.status;
  if (id && statusRaw && String(statusRaw).toUpperCase() !== 'PENDING') {
    try {
      await finalizeOrderAsPaid(id);
    } catch (err) {
      console.error('Falha ao processar webhook da EvoPay:', err.message);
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
