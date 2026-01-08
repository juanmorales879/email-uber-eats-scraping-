﻿const DEFAULT_QUERY = 'from:uber.com ("Uber Eats" OR "UberEats") ("Thanks for your order" OR "Your order" OR receipt)';
const SCOPES = 'https://www.googleapis.com/auth/gmail.readonly';
const DB_NAME = 'ubereats-receipts';
const STORE_NAME = 'orders';

let accessToken = null;
let tokenClient = null;
let orders = [];

const elements = {
  clientId: document.getElementById('clientId'),
  saveClientId: document.getElementById('saveClientId'),
  connectGmail: document.getElementById('connectGmail'),
  searchQuery: document.getElementById('searchQuery'),
  sync: document.getElementById('sync'),
  clearCache: document.getElementById('clearCache'),
  status: document.getElementById('status'),
  totalPaid: document.getElementById('totalPaid'),
  deliveryFees: document.getElementById('deliveryFees'),
  serviceFees: document.getElementById('serviceFees'),
  orderCount: document.getElementById('orderCount'),
  groupBy: document.getElementById('groupBy'),
  table: document.getElementById('table'),
  detailContent: document.getElementById('detailContent'),
};

function setStatus(message) {
  elements.status.textContent = message;
}

function formatMoney(value, currencySymbol) {
  if (!Number.isFinite(value)) {
    return '--';
  }
  const formatted = value.toFixed(2);
  return currencySymbol ? `${currencySymbol}${formatted}` : `$${formatted}`;
}

function parseMoney(text) {
  if (!text) {
    return null;
  }
  const usMatch = text.match(/US\$\s*([0-9][0-9.,]*)/i);
  if (usMatch) {
    return {
      currency: '$',
      value: normalizeNumber(usMatch[1]),
    };
  }
  const symbolMatch = text.match(/([$\u20ac\u00a3])\s*([0-9][0-9.,]*)/);
  if (symbolMatch) {
    return {
      currency: symbolMatch[1],
      value: normalizeNumber(symbolMatch[2]),
    };
  }
  const codeBefore = text.match(/\b(USD|EUR|GBP)\b\s*([0-9][0-9.,]*)/i);
  if (codeBefore) {
    return {
      currency: codeBefore[1].toUpperCase(),
      value: normalizeNumber(codeBefore[2]),
    };
  }
  const codeAfter = text.match(/([0-9][0-9.,]*)\s*\b(USD|EUR|GBP)\b/i);
  if (codeAfter) {
    return {
      currency: codeAfter[2].toUpperCase(),
      value: normalizeNumber(codeAfter[1]),
    };
  }
  return null;
}

function normalizeNumber(raw) {
  if (!raw) {
    return NaN;
  }
  const hasDot = raw.includes('.');
  const hasComma = raw.includes(',');
  let cleaned = raw;
  if (hasDot && hasComma) {
    cleaned = raw.replace(/,/g, '');
  } else if (!hasDot && hasComma) {
    cleaned = raw.replace(/,/g, '.');
  }
  cleaned = cleaned.replace(/[^0-9.]/g, '');
  return parseFloat(cleaned);
}

function normalizeWhitespace(text) {
  if (!text) {
    return '';
  }
  return text.replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function parseBareAmount(text) {
  if (!text) {
    return null;
  }
  const match = text.match(/([0-9]+[.,][0-9]{2})/);
  if (!match) {
    return null;
  }
  const value = normalizeNumber(match[1]);
  return Number.isFinite(value) ? { currency: '', value } : null;
}

/**
 * FIX: UTF-8 safe Base64URL decode (no escape/decodeURIComponent corruption).
 */
function decodeBase64Url(input) {
  if (!input) {
    return '';
  }
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '==='.slice((normalized.length + 3) % 4);
  const binary = atob(padded);

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

function decodeQuotedPrintable(input) {
  if (!input) {
    return '';
  }
  return input
    .replace(/=(\r?\n)/g, '')
    .replace(/=([A-Fa-f0-9]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function extractBodies(payload) {
  let htmlBody = '';
  let textBody = '';

  function decodePartBody(part) {
    if (!part || !part.body || !part.body.data) {
      return '';
    }
    let data = decodeBase64Url(part.body.data);
    const encoding = findHeader(part.headers || [], 'Content-Transfer-Encoding');
    if (encoding && encoding.toLowerCase().includes('quoted-printable')) {
      data = decodeQuotedPrintable(data);
    }
    return data;
  }

  function walk(part) {
    if (!part) {
      return;
    }
    if (part.mimeType === 'text/html') {
      htmlBody = decodePartBody(part);
    }
    if (part.mimeType === 'text/plain') {
      textBody = decodePartBody(part);
    }
    if (part.parts) {
      part.parts.forEach(walk);
    }
  }

  walk(payload);
  return { htmlBody, textBody };
}

function htmlToText(html) {
  if (!html) {
    return '';
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  if (!doc.body) {
    return '';
  }
  return doc.body.innerText || doc.body.textContent || '';
}

function findHeader(headers, name) {
  const header = headers.find((item) => item.name.toLowerCase() === name.toLowerCase());
  return header ? header.value : '';
}

function findMoneyForLabel(lines, labelRegex) {
  for (let i = 0; i < lines.length; i += 1) {
    const line = normalizeWhitespace(lines[i]);
    if (!labelRegex.test(line)) {
      continue;
    }
    const direct = parseMoney(line);
    if (direct && Number.isFinite(direct.value)) {
      return direct;
    }
    const next = lines[i + 1];
    const nextAmount = parseMoney(normalizeWhitespace(next || ''));
    if (nextAmount && Number.isFinite(nextAmount.value)) {
      return nextAmount;
    }
  }
  return null;
}

function findMoneyInText(text, labelRegex) {
  const normalized = normalizeWhitespace(text);
  if (!normalized) {
    return null;
  }
  const labelSource = labelRegex.source;
  const withSymbol = new RegExp(`${labelSource}\\s*[:\\-]?\\s*([$\u20ac\u00a3]\\s*[0-9][0-9.,]*)`, 'i');
  const symbolMatch = normalized.match(withSymbol);
  if (symbolMatch) {
    return parseMoney(symbolMatch[1]);
  }
  const withNumber = new RegExp(`${labelSource}\\s*[:\\-]?\\s*([0-9]+[.,][0-9]{2})`, 'i');
  const numberMatch = normalized.match(withNumber);
  if (numberMatch) {
    return parseBareAmount(numberMatch[1]);
  }
  const labelIndex = normalized.search(new RegExp(labelSource, 'i'));
  if (labelIndex === -1) {
    return null;
  }
  const windowText = normalized.slice(labelIndex, labelIndex + 140);
  const windowSymbol = windowText.match(/([$\u20ac\u00a3]\\s*[0-9][0-9.,]*)/);
  if (windowSymbol) {
    return parseMoney(windowSymbol[1]);
  }
  return parseBareAmount(windowText);
}

/**
 * FIX: DOM-first extraction helpers for table-based receipts (Uber Eats).
 */
function extractMoneyNearLabelFromDom(doc, labelRegex) {
  if (!doc || !doc.body) return null;

  const moneyRegex = /([$\u20ac\u00a3])\s*([0-9][0-9.,]*)/;
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);

  let node;
  while ((node = walker.nextNode())) {
    const t = normalizeWhitespace(node.nodeValue);
    if (!t || !labelRegex.test(t)) continue;

    // try parent element first
    const parentText = normalizeWhitespace(node.parentElement?.innerText || '');
    const m1 = parentText.match(moneyRegex);
    if (m1) return parseMoney(m1[0]);

    // then check nearby siblings up the tree
    let el = node.parentElement;
    for (let i = 0; i < 6 && el; i += 1) {
      const next = el.nextElementSibling;
      if (next) {
        const m2 = normalizeWhitespace(next.innerText || '').match(moneyRegex);
        if (m2) return parseMoney(m2[0]);
      }
      el = el.parentElement;
    }
  }
  return null;
}

function extractRestaurantFromDom(doc, subject) {
  const text = normalizeWhitespace(doc?.body?.innerText || '');
  // Common Uber phrasing: "Here's your receipt for <restaurant>."
  const m = text.match(/here's your receipt for\s+(.+?)(?:\.\s|$)/i);
  if (m && m[1]) return m[1].trim();

  // fallback to subject heuristics
  if (subject) {
    const subjectMatch = subject.match(/order from\s+(.+)/i);
    if (subjectMatch && subjectMatch[1]) return subjectMatch[1].trim();
  }
  return 'Unknown';
}

function extractRestaurant(lines, subject) {
  const patterns = [
    /order from\s+(.+)/i,
    /your order from\s+(.+)/i,
    /thanks for your order from\s+(.+)/i,
    /receipt for\s+(.+)/i,
  ];
  for (const line of lines) {
    for (const pattern of patterns) {
      const match = line.match(pattern);
      if (match && match[1]) {
        return match[1].trim();
      }
    }
  }
  if (subject) {
    const subjectMatch = subject.match(/order from\s+(.+)/i);
    if (subjectMatch && subjectMatch[1]) {
      return subjectMatch[1].trim();
    }
  }
  return 'Unknown';
}

/**
 * FIX: item parsing improvements:
 * - strips leading qty badge (e.g., "1 TwistMania")
 * - avoids misclassifying option lines as items
 */
function extractItems(lines) {
  const items = [];
  const skipLabels = [
    'subtotal',
    'delivery fee',
    'service fee',
    'total',
    'tip',
    'tax',
    'discount',
    'promotion',
    'uber eats',
    'order total',
    'size',
    'toppings',
    'extras',
  ];

  for (const lineRaw of lines) {
    const line = normalizeWhitespace(lineRaw);
    const lower = line.toLowerCase();
    if (!line || skipLabels.some((label) => lower.includes(label))) {
      continue;
    }

    const priceMatch = line.match(/(.+?)\s+(?:x(\d+)\s+)?([\$\u20ac\u00a3]\s*[0-9][0-9.,]*)/i);
    if (!priceMatch) {
      continue;
    }

    let name = priceMatch[1].trim();
    name = name.replace(/^\d+\s+/, ''); // remove leading qty badge

    const qty = priceMatch[2] ? parseInt(priceMatch[2], 10) : 1;
    const money = parseMoney(priceMatch[3]);

    if (!name || !money || !Number.isFinite(money.value)) {
      continue;
    }

    // avoid treating modifier lines like "Extra - Cinnamon & sugar $0.50" as items
    if (/^extra\s*-/i.test(name) || /^topping\s*-/i.test(name)) {
      continue;
    }

    items.push({ name, qty, price: money.value, currency: money.currency });
  }

  return items;
}

function parseReceipt(message) {
  const headers = message.payload.headers || [];
  const subject = findHeader(headers, 'Subject');
  const from = findHeader(headers, 'From');
  const dateMs = parseInt(message.internalDate, 10);
  const date = Number.isFinite(dateMs) ? new Date(dateMs).toISOString() : '';

  const bodies = extractBodies(message.payload);

  let doc = null;
  if (bodies.htmlBody) {
    doc = new DOMParser().parseFromString(bodies.htmlBody, 'text/html');
  }

  // Prefer DOM-based parsing, fallback to text conversions
  const text = doc ? (doc.body?.innerText || '') : (htmlToText(bodies.htmlBody) || bodies.textBody || '');
  const lines = text.split(/\r?\n/).map((line) => normalizeWhitespace(line)).filter(Boolean);
  const normalizedText = normalizeWhitespace(text);

  const restaurant = doc ? extractRestaurantFromDom(doc, subject) : extractRestaurant(lines, subject);

  const deliveryFee =
    (doc && extractMoneyNearLabelFromDom(doc, /delivery fee/i)) ||
    findMoneyForLabel(lines, /delivery fee/i) ||
    findMoneyInText(normalizedText, /delivery fee/i);

  const serviceFee =
    (doc && extractMoneyNearLabelFromDom(doc, /service fee/i)) ||
    findMoneyForLabel(lines, /service fee/i) ||
    findMoneyInText(normalizedText, /service fee/i);

  const subtotal =
    (doc && extractMoneyNearLabelFromDom(doc, /subtotal/i)) ||
    findMoneyForLabel(lines, /subtotal/i) ||
    findMoneyInText(normalizedText, /subtotal/i);

  const tip =
    (doc && extractMoneyNearLabelFromDom(doc, /\btip\b/i)) ||
    findMoneyForLabel(lines, /\btip\b/i) ||
    findMoneyInText(normalizedText, /\btip\b/i);

  const discounts =
    (doc && extractMoneyNearLabelFromDom(doc, /discount|promotion/i)) ||
    findMoneyForLabel(lines, /discount|promotion/i) ||
    findMoneyInText(normalizedText, /discount|promotion/i);

  const taxes =
    (doc && extractMoneyNearLabelFromDom(doc, /\btax\b/i)) ||
    findMoneyForLabel(lines, /\btax\b/i) ||
    findMoneyInText(normalizedText, /\btax\b/i);

  const total =
    (doc && extractMoneyNearLabelFromDom(doc, /total\b/i)) ||
    findMoneyForLabel(lines, /total paid|total/i) ||
    findMoneyInText(normalizedText, /total paid|total/i);

  const currency =
    total?.currency ||
    deliveryFee?.currency ||
    serviceFee?.currency ||
    subtotal?.currency ||
    tip?.currency ||
    taxes?.currency ||
    '';

  const items = extractItems(lines);

  const order = {
    id: message.id,
    threadId: message.threadId,
    date,
    restaurant,
    items,
    subtotal: subtotal ? subtotal.value : null,
    delivery_fee: deliveryFee ? deliveryFee.value : null,
    service_fee: serviceFee ? serviceFee.value : null,
    taxes_fees: taxes ? taxes.value : null,
    discounts: discounts ? discounts.value : null,
    tip: tip ? tip.value : null,
    total: total ? total.value : null,
    currency,
    raw_subject: subject,
    raw_sender: from,
    snippet: message.snippet || '',
    partial: !total || restaurant === 'Unknown',
  };

  return order;
}

function summarizeTotals(data) {
  let totalPaid = 0;
  let deliveryFees = 0;
  let serviceFees = 0;
  let count = 0;

  data.forEach((order) => {
    if (Number.isFinite(order.total)) {
      totalPaid += order.total;
    }
    if (Number.isFinite(order.delivery_fee)) {
      deliveryFees += order.delivery_fee;
    }
    if (Number.isFinite(order.service_fee)) {
      serviceFees += order.service_fee;
    }
    count += 1;
  });

  elements.totalPaid.textContent = formatMoney(totalPaid, '$');
  elements.deliveryFees.textContent = formatMoney(deliveryFees, '$');
  elements.serviceFees.textContent = formatMoney(serviceFees, '$');
  elements.orderCount.textContent = `${count}`;
}

function renderTableHeader(columns) {
  const header = document.createElement('div');
  header.className = 'row header';
  columns.forEach((col) => {
    const span = document.createElement('span');
    span.textContent = col;
    header.appendChild(span);
  });
  return header;
}

function renderOrdersTable(data) {
  elements.table.innerHTML = '';
  elements.table.appendChild(renderTableHeader(['Date', 'Restaurant', 'Total', 'Delivery', 'Service', 'Status']));

  data.forEach((order) => {
    const row = document.createElement('div');
    row.className = 'row';
    row.dataset.id = order.id;
    row.innerHTML = `
      <span>${order.date ? new Date(order.date).toLocaleDateString() : 'Unknown'}</span>
      <span>${order.restaurant || 'Unknown'}</span>
      <span>${formatMoney(order.total, '$')}</span>
      <span>${formatMoney(order.delivery_fee, '$')}</span>
      <span>${formatMoney(order.service_fee, '$')}</span>
      <span>${order.partial ? 'Partial' : 'OK'}</span>
    `;
    row.addEventListener('click', () => renderDetail(order));
    elements.table.appendChild(row);
  });
}

function renderGroupTable(groupKey) {
  const groups = {};
  orders.forEach((order) => {
    let key = 'Unknown';
    if (groupKey === 'year' && order.date) {
      key = new Date(order.date).getFullYear().toString();
    }
    if (groupKey === 'restaurant') {
      key = order.restaurant || 'Unknown';
    }
    if (!groups[key]) {
      groups[key] = { count: 0, total: 0, delivery: 0, service: 0 };
    }
    groups[key].count += 1;
    groups[key].total += Number.isFinite(order.total) ? order.total : 0;
    groups[key].delivery += Number.isFinite(order.delivery_fee) ? order.delivery_fee : 0;
    groups[key].service += Number.isFinite(order.service_fee) ? order.service_fee : 0;
  });

  elements.table.innerHTML = '';
  const headerLabel = groupKey === 'year' ? 'Year' : 'Restaurant';
  elements.table.appendChild(renderTableHeader([headerLabel, 'Orders', 'Total', 'Delivery', 'Service']));

  Object.keys(groups)
    .sort()
    .forEach((key) => {
      const group = groups[key];
      const row = document.createElement('div');
      row.className = 'row';
      row.innerHTML = `
        <span>${key}</span>
        <span>${group.count}</span>
        <span>${formatMoney(group.total, '$')}</span>
        <span>${formatMoney(group.delivery, '$')}</span>
        <span>${formatMoney(group.service, '$')}</span>
      `;
      elements.table.appendChild(row);
    });
}

function renderDetail(order) {
  if (!order) {
    elements.detailContent.textContent = 'Select an order to view details.';
    return;
  }

  const detail = document.createElement('div');
  detail.className = 'detail-grid';
  detail.innerHTML = `
    <div><strong>Restaurant:</strong> ${order.restaurant || 'Unknown'}</div>
    <div><strong>Date:</strong> ${order.date ? new Date(order.date).toLocaleString() : 'Unknown'}</div>
    <div><strong>Total (AFV):</strong> ${formatMoney(order.total, '$')}</div>
    <div><strong>Delivery Fee:</strong> ${formatMoney(order.delivery_fee, '$')}</div>
    <div><strong>Service Fee:</strong> ${formatMoney(order.service_fee, '$')}</div>
    <div><strong>Taxes:</strong> ${formatMoney(order.taxes_fees, '$')}</div>
    <div><strong>Tip:</strong> ${formatMoney(order.tip, '$')}</div>
    <div><strong>Discounts:</strong> ${formatMoney(order.discounts, '$')}</div>
    <div><strong>Gmail Subject:</strong> ${order.raw_subject || 'Unknown'}</div>
  `;

  const items = document.createElement('div');
  items.className = 'detail-items';
  items.innerHTML = '<strong>Items:</strong>';
  if (order.items && order.items.length) {
    const list = document.createElement('ul');
    order.items.forEach((item) => {
      const li = document.createElement('li');
      li.textContent = `${item.name} x${item.qty} - ${formatMoney(item.price, '$')}`;
      list.appendChild(li);
    });
    items.appendChild(list);
  } else {
    const empty = document.createElement('p');
    empty.textContent = 'No line items parsed.';
    items.appendChild(empty);
  }

  elements.detailContent.innerHTML = '';
  elements.detailContent.appendChild(detail);
  elements.detailContent.appendChild(items);
}

async function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function saveOrdersToDb(data) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    data.forEach((order) => store.put(order));
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function loadOrdersFromDb() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readonly');
    const store = tx.objectStore(STORE_NAME);
    const request = store.getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error);
  });
}

async function clearDb() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    const request = store.clear();
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error);
  });
}

function initTokenClient(clientId) {
  if (!clientId) {
    setStatus('Add your Google OAuth Client ID first.');
    return;
  }
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: SCOPES,
    callback: (tokenResponse) => {
      if (tokenResponse && tokenResponse.access_token) {
        accessToken = tokenResponse.access_token;
        setStatus('Connected. Ready to scan Gmail.');
      }
    },
  });
}

async function fetchJson(url) {
  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Gmail API error: ${response.status} ${text}`);
  }
  return response.json();
}

async function fetchMessageIds(query) {
  let ids = [];
  let pageToken = '';
  do {
    const url = new URL('https://www.googleapis.com/gmail/v1/users/me/messages');
    url.searchParams.set('q', query);
    url.searchParams.set('maxResults', '200');
    if (pageToken) {
      url.searchParams.set('pageToken', pageToken);
    }
    const data = await fetchJson(url.toString());
    if (data.messages) {
      ids = ids.concat(data.messages.map((message) => message.id));
    }
    pageToken = data.nextPageToken || '';
  } while (pageToken);

  return ids;
}

async function fetchMessage(id) {
  const url = `https://www.googleapis.com/gmail/v1/users/me/messages/${id}?format=full`;
  return fetchJson(url);
}

async function syncOrders() {
  if (!accessToken) {
    setStatus('Connect Gmail first.');
    return;
  }

  const query = elements.searchQuery.value.trim() || DEFAULT_QUERY;
  setStatus('Searching Gmail...');

  try {
    const ids = await fetchMessageIds(query);
    if (!ids.length) {
      setStatus('No receipts found for this query.');
      orders = [];
      summarizeTotals(orders);
      renderOrdersTable(orders);
      return;
    }

    setStatus(`Found ${ids.length} messages. Parsing receipts...`);
    const parsed = [];

    for (let i = 0; i < ids.length; i += 1) {
      const message = await fetchMessage(ids[i]);
      const order = parseReceipt(message);
      parsed.push(order);
      if (i % 10 === 0 || i === ids.length - 1) {
        setStatus(`Parsing ${i + 1} of ${ids.length}...`);
      }
    }

    orders = parsed.sort((a, b) => (a.date < b.date ? 1 : -1));
    await saveOrdersToDb(orders);
    localStorage.setItem('lastQuery', query);
    localStorage.setItem('lastSyncAt', new Date().toISOString());

    setStatus(`Loaded ${orders.length} receipts.`);
    refreshUi();
  } catch (error) {
    setStatus(`Error: ${error.message}`);
  }
}

function refreshUi() {
  summarizeTotals(orders);
  const mode = elements.groupBy.value;
  if (mode === 'orders') {
    renderOrdersTable(orders);
  } else {
    renderGroupTable(mode);
  }
}

function loadConfig() {
  const savedClientId = localStorage.getItem('clientId') || '';
  elements.clientId.value = savedClientId;
  elements.searchQuery.value = localStorage.getItem('lastQuery') || DEFAULT_QUERY;
  if (savedClientId) {
    initTokenClient(savedClientId);
  }
}

async function init() {
  loadConfig();
  orders = await loadOrdersFromDb();
  refreshUi();
  setStatus(orders.length ? 'Loaded cached receipts.' : 'Not connected.');

  elements.saveClientId.addEventListener('click', () => {
    const clientId = elements.clientId.value.trim();
    if (!clientId) {
      setStatus('Client ID is required.');
      return;
    }
    localStorage.setItem('clientId', clientId);
    initTokenClient(clientId);
    setStatus('Client ID saved.');
  });

  elements.connectGmail.addEventListener('click', () => {
    const clientId = elements.clientId.value.trim();
    if (!clientId) {
      setStatus('Client ID is required.');
      return;
    }
    if (!tokenClient) {
      initTokenClient(clientId);
    }
    tokenClient.requestAccessToken({ prompt: 'consent' });
  });

  elements.sync.addEventListener('click', syncOrders);

  elements.groupBy.addEventListener('change', refreshUi);

  elements.clearCache.addEventListener('click', async () => {
    await clearDb();
    orders = [];
    refreshUi();
    renderDetail(null);
    setStatus('Local cache cleared.');
  });
}

window.addEventListener('load', init);
