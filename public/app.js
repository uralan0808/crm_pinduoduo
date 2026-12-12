const statuses = {
  new: 'Новая', review: 'На проверке', approved: 'Оплата разрешена',
  paid: 'Оплачена', completed: 'Завершена', cancelled: 'Отменена', sent: 'Разрешение отправлено'
};
const actions = {
  new: [['review', 'Взять в работу'], ['cancelled', 'Отменить заявку']],
  review: [['approved', 'Разрешить оплату'], ['cancelled', 'Отменить заявку']],
  approved: [['paid', 'Отметить оплату']],
  paid: [['completed', 'Завершить заявку']]
};
const views = {
  orders: ['Заявки', 'Управляйте заказами, поступившими из Telegram.', 'Все заявки'],
  customers: ['Клиенты', 'Откройте карточку клиента, чтобы увидеть всю историю его заказов.', 'Все клиенты'],
  payments: ['Разрешения на оплату', 'Проверяйте, кому одобрена оплата и когда бот отправил разрешение.', 'Журнал разрешений']
};
const $ = id => document.getElementById(id);
let orders = [];
let view = 'orders';
let loaded = false;
let refreshId = 0;
const date = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Moscow'
});
const formatDate = value => date.format(new Date(value));

function node(tag, value, classes) {
  const element = document.createElement(tag);
  if (value != null) element.textContent = value;
  if (classes) element.className = classes;
  return element;
}
function button(text, onClick, classes = 'link') {
  const element = node('button', text, classes);
  element.type = 'button';
  element.addEventListener('click', onClick);
  return element;
}
const badge = status => node('span', statuses[status], 'pill ' + status);
const identity = order => order.username ? '@' + order.username : 'Telegram ID ' + order.telegram_id;
async function request(path, options) {
  const response = await fetch('/api/' + path, options);
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
function customers() {
  const result = new Map();
  for (const order of orders) {
    if (!result.has(order.telegram_id)) result.set(order.telegram_id, []);
    result.get(order.telegram_id).push(order);
  }
  return [...result.values()];
}
function metrics() {
  const count = status => orders.filter(order => order.status === status).length;
  const values = {
    orders: [['Всего заявок', orders.length], ['Новые', count('new')],
      ['На проверке', count('review')], ['Оплачены', count('paid') + count('completed')]],
    customers: [['Всего клиентов', customers().length],
      ['С повторными заказами', customers().filter(history => history.length > 1).length]],
    payments: [['В очереди на отправку', orders.filter(order => order.approved_at && !order.sent_at).length],
      ['Отправлено ботом', orders.filter(order => order.sent_at).length]]
  };
  $('metrics').replaceChildren(...values[view].map(([label, total]) => {
    const card = node('div', label, 'metric');
    card.append(node('strong', loaded ? total : '—'));
    return card;
  }));
}
function table(headers, rows) {
  const result = node('table');
  const header = result.createTHead().insertRow();
  for (const label of headers) header.append(node('th', label));
  const body = result.createTBody();
  for (const values of rows) {
    const row = body.insertRow();
    for (const value of values) row.insertCell().append(value);
  }
  return result;
}
function clientCell(order) {
  const cell = node('div');
  cell.append(button(order.full_name, () => openCustomer(order.telegram_id)), node('div', identity(order), 'secondary'));
  return cell;
}
function orderLink(order) {
  return button('#' + order.order_id, () => openOrder(order.order_id));
}
function render() {
  const [title, description, listTitle] = views[view];
  $('heading').textContent = title;
  $('breadcrumb').textContent = title;
  document.title = title + ' · Pinduoduo CRM';
  $('description').textContent = description;
  $('list-title').textContent = listTitle;
  $('filter').hidden = view !== 'orders';
  for (const tab of document.querySelectorAll('nav button')) {
    if (tab.dataset.view === view) tab.setAttribute('aria-current', 'page');
    else tab.removeAttribute('aria-current');
  }
  metrics();
  const query = $('search').value.trim().toLocaleLowerCase('ru').replace(/^[@#]/, '');
  const matches = order => [
    order.order_id, order.telegram_id, order.full_name, order.username, ...order.items.map(item => item.title)
  ].some(value => String(value ?? '').toLocaleLowerCase('ru').includes(query));
  let headers;
  let rows;
  if (view === 'customers') {
    headers = ['Клиент', 'Telegram ID', 'Заявки', 'Последняя заявка'];
    rows = customers().filter(history => history.some(matches)).map(([latest, ...rest]) =>
      [clientCell(latest), String(latest.telegram_id), String(rest.length + 1), formatDate(latest.created_at)]);
  } else if (view === 'payments') {
    headers = ['Заявка', 'Клиент', 'Одобрено (МСК)', 'Отправка ботом'];
    rows = orders.filter(order => order.approved_at && matches(order)).map(order =>
      [orderLink(order), clientCell(order), formatDate(order.approved_at),
        order.sent_at ? formatDate(order.sent_at) + ' (МСК)' : node('span', 'В очереди', 'pill approved')]);
  } else {
    headers = ['Заявка', 'Клиент', 'Товары', 'Дата (МСК)', 'Статус'];
    rows = orders.filter(order => matches(order) && (!$('filter').value || $('filter').value === order.status))
      .map(order => [orderLink(order), clientCell(order),
        order.items[0].title + (order.items.length > 1 ? ' +' + (order.items.length - 1) : ''),
        formatDate(order.created_at), badge(order.status)]);
  }
  $('count').textContent = loaded && rows.length ? 'Записей: ' + rows.length : '';
  if (rows.length) {
    $('results').replaceChildren(table(headers, rows));
    return;
  }
  const empty = node('div', null, 'empty');
  const titles = { orders: 'Заявок пока нет', customers: 'Клиентов пока нет', payments: 'Разрешений пока нет' };
  const filtered = query || (view === 'orders' && $('filter').value);
  empty.append(node('strong', loaded ? (filtered ? 'Ничего не найдено' : titles[view]) : 'Загрузка данных'),
    ...(loaded && !filtered ? [node('p', view === 'payments'
      ? 'Разрешение появится после одобрения заявки.'
      : 'Данные появятся после первой заявки из Telegram.')] : []));
  $('results').replaceChildren(empty);
}
async function refresh() {
  const id = ++refreshId;
  $('refresh').disabled = true;
  try {
    const data = await request('dashboard');
    if (id !== refreshId) return;
    orders = data.orders;
    loaded = true;
    $('notice').textContent = '';
    render();
  } catch (error) {
    if (id !== refreshId) return;
    $('notice').textContent = 'Не удалось загрузить данные. ' + error.message;
    if (!loaded) $('results').replaceChildren();
    throw error;
  } finally {
    if (id === refreshId) $('refresh').disabled = false;
  }
}
function showDetail(title, ...content) {
  $('detail-title').textContent = title;
  $('detail-body').replaceChildren(...content);
  if (!$('detail').open) $('detail').showModal();
}
function listSection(title, entries) {
  const section = node('section', null, 'detail-section');
  const list = node('ul');
  for (const entry of entries) {
    const item = node('li');
    item.append(...entry);
    list.append(item);
  }
  section.append(node('h3', title), list);
  return section;
}
function openCustomer(id) {
  const history = orders.filter(order => order.telegram_id === id);
  const latest = history[0];
  showDetail(latest.full_name, node('p', [latest.username && '@' + latest.username,
    'Telegram ID ' + latest.telegram_id].filter(Boolean).join(' · ')),
  listSection('История заявок', history.map(order => {
    const row = node('div', null, 'detail-row');
    row.append(orderLink(order), badge(order.status), node('span', formatDate(order.created_at) + ' (МСК)', 'secondary'));
    return [row];
  })));
}
async function openOrder(id) {
  const order = orders.find(record => record.order_id === id);
  const summary = node('div', null, 'detail-row');
  summary.append(badge(order.status), clientCell(order), node('span', formatDate(order.created_at) + ' (МСК)', 'secondary'));
  const products = listSection('Товары', order.items.map(item => {
    const link = node('a', item.title);
    link.href = item.product_url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const options = [item.quantity + ' шт.', item.size && 'Размер ' + item.size,
      item.color && 'Цвет ' + item.color, item.variant].filter(Boolean);
    return [link, node('div', options.join(' · ')), ...(item.notes ? [node('p', item.notes)] : [])];
  }));
  const controls = node('div', null, 'actions');
  const errorMessage = node('p', null, 'error');
  errorMessage.setAttribute('role', 'status');
  for (const [status, label] of actions[order.status] ?? []) {
    if (status === 'paid' && !order.sent_at) continue;
    controls.append(button(label, async () => {
      if (['approved', 'cancelled'].includes(status) && !window.confirm(label + ' для заявки #' + id + '?')) return;
      for (const control of controls.children) control.disabled = true;
      try {
        await request('orders/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status }) });
        await refresh();
        if ($('detail-body').contains(controls)) await openOrder(id);
      } catch (error) {
        errorMessage.textContent = error.message;
        for (const control of controls.children) control.disabled = false;
      }
    }, status === 'cancelled' ? 'button' : 'button primary'));
  }
  const history = node('div');
  showDetail('Заявка #' + id, summary, products, controls,
    ...(order.approved_at && !order.sent_at ? [node('p', 'Разрешение ждёт отправки ботом.', 'secondary')] : []),
    errorMessage, history);
  try {
    const { events } = await request('orders/' + id);
    history.append(listSection('История статусов', events.map(event =>
      [badge(event.status), node('div', formatDate(event.at) + ' (МСК)', 'secondary')])));
  } catch (error) {
    history.append(node('p', error.message, 'error'));
  }
}
for (const [key, label] of Object.entries(statuses)) {
  if (key !== 'sent') $('filter').add(new Option(label, key));
}
for (const tab of document.querySelectorAll('nav button')) {
  tab.addEventListener('click', () => {
    view = tab.dataset.view;
    $('search').value = '';
    $('filter').value = '';
    render();
    refresh().catch(() => {});
  });
}
$('search').addEventListener('input', render);
$('filter').addEventListener('change', render);
$('refresh').addEventListener('click', () => refresh().catch(() => {}));
render();
refresh().catch(() => {});
