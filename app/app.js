'use strict';
const token = document.querySelector('meta[name="oak-session"]').content;
function storageKey(key) { return typeof OakConnection !== 'undefined' ? OakConnection.storageKey(key) : key; }
const $ = id => document.getElementById(id);
let state = null, selected = typeof OakConnection !== 'undefined' ? 'channel:0' : 'channel:1', rows = [], limit = 100, busy = false, polling = false;
let lastConversation = selected;
const earlierContexts = new Map();
let renderKey = '', navKey = '', query = '', searchTimer, pollAgain = false;
let draftRequests = {};
let seen = {}, drafts = {};
let blockRules = [];
let view = 'messages';
const radioMap = new OakRadioMap();
try { seen = JSON.parse(localStorage.getItem(storageKey('oak-seen')) || '{}'); } catch (_) {}
try { drafts = JSON.parse(sessionStorage.getItem(storageKey('oak-drafts')) || '{}'); } catch (_) {}
try { draftRequests = JSON.parse(sessionStorage.getItem(storageKey('oak-draft-requests')) || '{}'); } catch (_) {}
const enc = new TextEncoder();
let notificationCursor = null, notificationFailure = '';
let alertPageEnd = 0;
let systemNotifications = false;
const unreadNotifications = new Map();
const notificationIcon = document.querySelector('link[rel="icon"]');
const normalIcon = notificationIcon.href;
const unreadIcon = new URL('favicon-unread.svg', normalIcon).href;
try {systemNotifications = localStorage.getItem(storageKey('oak-notifications')) === 'true';} catch (_) {}
function qualifiesForNotification(message) {
  if (message.direction !== 'in' || isBlockedMessage(message)) return false;
  const owned = (state?.nodes || []).filter(n => n.own || n.self);
  const keys = new Set(owned.map(n => n.public_key || n.id));
  if (state?.radio.public_key) keys.add(state.radio.public_key);
  const names = new Set(owned.map(n => n.name.trim().toLowerCase()));
  if (state?.radio.name) names.add(state.radio.name.trim().toLowerCase());
  for (const contact of state?.contacts || []) {
    if (keys.has(contact.public_key) && contact.adv_name) names.add(contact.adv_name.trim().toLowerCase());
  }
  const sender = message.sender.trim().toLowerCase();
  if (message.conversation.startsWith('dm:')) {
    // Incoming DMs were decrypted by the connected radio. Unresolved senders
    // may be key prefixes; suppress prefixes belonging to any owned radio too.
    return !Array.from(keys).some(key => key && (key === sender || (sender.length >= 12 && key.startsWith(sender))));
  }
  // Channel names and @mentions are self-reported, not authenticated identities.
  if (!message.conversation.startsWith('channel:') || names.has(sender) || keys.has(sender)) return false;
  const recipient = leadingRecipient(message);
  return !!recipient && names.has(recipient);
}
function updateNotificationBadge() {
  const panel = $('messages');
  const reading = !document.hidden && document.hasFocus() && view === 'messages' && !panel.hidden;
  const viewport = reading ? panel.getBoundingClientRect() : null;
  const visible = new Set();
  if (reading) {
    for (const el of panel.querySelectorAll('details[data-message-id]')) {
      const rect = el.getBoundingClientRect();
      if (rect.bottom > viewport.top && rect.top < viewport.bottom) visible.add(Number(el.dataset.messageId));
    }
  }
  let earlier = 0;
  for (const [id, message] of unreadNotifications) {
    if (isBlockedMessage(message) || (message.conversation === selected && visible.has(id))) unreadNotifications.delete(id);
    else if (message.conversation === selected && id < rows[0]?.id) earlier = Math.max(earlier, id);
  }
  const jump = $('alert-jump');
  jump.hidden = view !== 'messages' || !!query || !(alertPageEnd || earlier);
  if (!jump.hidden) {
    const label = alertPageEnd ? 'Back to latest' : 'View earlier alert';
    if (jump.textContent !== label) jump.textContent = label;
    jump.value = String(earlier);
  }
  const href = unreadNotifications.size ? unreadIcon : normalIcon;
  if (notificationIcon.href !== href) notificationIcon.href = href;
}
function renderNotificationSettings() {
  const supported = typeof Notification !== 'undefined' && window.isSecureContext;
  const permission = supported ? Notification.permission : 'unavailable';
  const enabled = systemNotifications && permission === 'granted';
  $('notifications-toggle').textContent = enabled ? 'Disable system notifications' : 'Enable system notifications';
  $('notifications-toggle').disabled = !supported || permission === 'denied';
  $('notifications-toggle').setAttribute('aria-pressed', String(enabled));
  $('notifications-status').textContent = notificationFailure || (!supported
    ? 'System notifications need a supported browser on HTTPS or localhost. The tab dot still works.'
    : permission === 'denied' ? 'Notifications are blocked in this browser’s site settings. The tab dot still works.'
    : enabled ? 'System notifications are on. Keep this app open to receive messages.'
    : 'System notifications are off. The tab dot still works while this app is open.');
}
async function toggleSystemNotifications() {
  notificationFailure = '';
  if (systemNotifications && Notification.permission === 'granted') systemNotifications = false;
  else {
    try {systemNotifications = (await Notification.requestPermission()) === 'granted';}
    catch (_) {notificationFailure = 'This browser could not enable system notifications. The tab dot still works.';}
  }
  try {localStorage.setItem(storageKey('oak-notifications'), String(systemNotifications));} catch (_) {}
  renderNotificationSettings();
}
function notifyMessage(message) {
  unreadNotifications.set(message.id, message);
  if (!systemNotifications || typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const notification = new Notification('Oak Mesh · '+messageSenderName(message), {
      body: message.text, icon: normalIcon,
      tag: storageKey('oak-message-'+message.id),
    });
    notification.onclick = () => {
      window.focus();
      query = ''; $('search').value = '';
      choose(message.conversation);
      notification.close();
    };
  } catch (_) {
    notificationFailure = 'System notifications could not be displayed in this browser. The tab dot still works.';
  }
}
async function pollMessageNotifications() {
  // Messages waiting on a companion at connection time belong to the opening history.
  if (state.connection?.syncing) return;
  const latest = Math.max(0, ...state.conversations.map(c => c.latest_id));
  // Opening the app establishes a baseline, without notifying for saved history.
  if (notificationCursor === null) notificationCursor = latest;
  if (latest > notificationCursor) {
    const incoming = [];
    let before = latest + 1;
    // Read all new conversations, including while viewing the map or searching.
    // Page backwards so bursts larger than one page are not silently dropped.
    while (before > notificationCursor + 1) {
      const page = await api('/api/messages?limit=500&before='+before);
      if (!page.messages.length) break;
      incoming.push(...page.messages.filter(m => m.id > notificationCursor));
      const oldest = page.messages[0].id;
      if (oldest >= before) throw new Error('Message notification pagination did not advance.');
      before = oldest;
      if (page.messages.length < 500) break;
    }
    for (const message of incoming.sort((a,b) => a.id-b.id)) {
      if (qualifiesForNotification(message)) notifyMessage(message);
    }
    notificationCursor = latest;
  }
  updateNotificationBadge();
  renderNotificationSettings();
}
function dateLabel(stamp) {
  if (!stamp) return 'Unknown local date';
  const date = new Date(stamp*1000), today = new Date(), yesterday = new Date();
  yesterday.setDate(today.getDate()-1);
  if (date.toDateString() === today.toDateString()) return 'Today';
  if (date.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return date.toLocaleDateString([], {weekday:'short', month:'short', day:'numeric'});
}
function relativeAge(stamp) {
  const seconds = Math.floor(Date.now()/1000-stamp);
  if (!stamp || !Number.isFinite(seconds) || seconds < -60) return {text:'?', level:'unknown', label:'Time unknown'};
  if (seconds < 10) return {text:'now', level:'now', label:'Just now'};
  if (seconds < 60) return {text:seconds+'s', level:'now', label:seconds+' seconds ago'};
  if (seconds < 3600) return {text:Math.floor(seconds/60)+'m', level:'minutes', label:Math.floor(seconds/60)+' minutes ago'};
  if (seconds < 86400) return {text:Math.floor(seconds/3600)+'h', level:'hours', label:Math.floor(seconds/3600)+' hours ago'};
  if (dateLabel(stamp) === 'Yesterday') return {text:'yesterday', level:'days', label:'Yesterday'};
  return {text:Math.floor(seconds/86400)+'d', level:'days', label:Math.floor(seconds/86400)+' days ago'};
}
function ageCue(stamp, description, prefix='', conversation='', messageId=0) {
  const cue = node('span');
  cue.dataset.ageStamp = String(stamp || 0);
  cue.dataset.ageDescription = description;
  cue.dataset.agePrefix = prefix;
  cue.dataset.ageConversation = conversation;
  cue.dataset.ageMessageId = String(messageId || 0);
  cue.setAttribute('role','img');
  cue.setAttribute('aria-live','off');
  const dial = node('span','age-dial'); dial.setAttribute('aria-hidden','true');
  cue.append(node('span','age-prefix',prefix),dial,node('span','age-caption'));
  updateAgeCue(cue);
  return cue;
}
function updateAgeCue(cue) {
  const stamp = Number(cue.dataset.ageStamp), age = relativeAge(stamp);
  const seconds = Math.max(0,Math.floor(Date.now()/1000-stamp));
  const messageId = Number(cue.dataset.ageMessageId);
  const read = messageId > 0 && messageId <= (seen[cue.dataset.ageConversation] || 0);
  cue.className = 'age-cue age-'+age.level+(read ? ' age-read' : '');
  const dial = cue.children[1], caption = cue.children[2];
  // One clockwise turn is one hour. Whole-minute steps avoid hairline slivers
  // on the compact face; the tooltip still reports seconds for new arrivals.
  dial.style.setProperty('--age-angle', (age.level === 'unknown' ? 0 : Math.min(360,Math.floor(seconds/60)*6))+'deg');
  dial.hidden = age.level !== 'now' && age.level !== 'minutes';
  caption.textContent = dial.hidden ? age.text : '';
  const label = cue.dataset.ageDescription+': '+age.label;
  cue.title = label;
  cue.setAttribute('aria-label',label);
}
function refreshMessageAges() {
  // Update labels in place: no rebuilt bubbles, lost focus, or scroll movement.
  for (const id of ['messages','channels','owned-nodes','contacts']) {
    for (const cue of $(id).querySelectorAll('[data-age-stamp]')) updateAgeCue(cue);
  }
  for (const day of $('messages').querySelectorAll('[data-day-stamp]')) day.textContent = dateLabel(Number(day.dataset.dayStamp));
}
function nearLatest() {
  const list = $('messages');
  return list.scrollHeight - list.scrollTop - list.clientHeight < 28;
}
function markViewedConversationRead() {
  const jump = $('latest');
  jump.hidden = view !== 'messages' || !!query || !!alertPageEnd || nearLatest() || selected.startsWith('node:');
  if (!jump.hidden) {
    const unseen = rows.filter(m => m.direction === 'in' && m.id > (seen[selected] || 0) && !isBlockedMessage(m));
    jump.textContent = unseen.length ? unseen.length+' new ↓' : 'Latest ↓';
    return;
  }
  if (document.hidden || view !== 'messages' || query || alertPageEnd || !rows.length || $('messages').hidden) return;
  const latest = rows[rows.length-1];
  if (latest.conversation !== selected) return;
  if (latest.id > (seen[selected] || 0)) {
    seen[selected] = latest.id;
    try {localStorage.setItem(storageKey('oak-seen'),JSON.stringify(seen));} catch (_) {}
    renderNav();
  }
  refreshMessageAges();
}
function node(tag, cls, text) { const el = document.createElement(tag); if (cls) el.className = cls; if (text !== undefined) el.textContent = text; return el; }
async function api(path, data) {
  if (typeof OakConnection !== 'undefined') return OakConnection.api(path, data);
  const options = {headers:{Authorization:'Bearer ' + token}};
  if (data !== undefined) { options.method = 'POST'; options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(data); }
  const response = await fetch(path, options);
  if (response.status === 401) throw new Error('Reload Oak Mesh to renew your local session');
  let value; try { value = await response.json(); } catch (_) { throw new Error('The local service did not return a response.'); }
  if (!response.ok) throw new Error(value.error || 'Request failed');
  return value;
}
function showError(message) { $('error').textContent = message; $('error').hidden = !message; }
function contactName(key) { const c = (state?.contacts || []).find(c => c.public_key === key); return c ? c.adv_name || key.slice(0,12) : key.slice(0,12); }
function conversationName(id) {
  const c = (state?.channels || []).find(c => c.id === id);
  if (c) return c.name;
  if (id.startsWith('dm:')) return contactName(id.slice(3));
  return id === 'channel:0' ? 'Public' : 'Channel '+id.split(':')[1];
}
function navButton(id, name, subtitle, symbol) {
  const button = node('button','nav-item channel-item'+(selected === id ? ' selected' : ''));
  button.type = 'button'; button.setAttribute('aria-current', selected === id ? 'page' : 'false');
  button.append(node('span','nav-symbol',symbol));
  const text = node('span','nav-text'); text.append(node('strong','',name)); button.append(text);
  button.title = subtitle; button.setAttribute('aria-label',name+' · '+subtitle);
  const summary = state.conversations.find(c => c.conversation === id);
  if (summary?.last_activity) {
    text.append(ageCue(summary.last_activity,'Latest message saved or submitted on this computer','',id,summary.latest_id));
    button.setAttribute('aria-label',name+' · '+subtitle+' · Latest message '+relativeAge(summary.last_activity).label);
  }
  if (summary && summary.latest_id > (seen[id] || 0) && id !== selected) button.append(node('span','unread','•'));
  button.addEventListener('click', () => choose(id));
  return button;
}
let selectedNode = null;
function heardLabel(n) {
  if (n.self) return 'This radio';
  const relay = state?.roof_activity;
  if (n.id === relay?.id && relay.last_relay_seen && (!n.last_heard || relay.last_relay_seen > n.last_heard)) return 'Relay seen '+age(Date.now()/1000-relay.last_relay_seen)+' ago (inferred)';
  if (!n.last_heard) return state?.connection?.portable && n.public_key ? 'Saved contact · No messages here' : 'Not heard yet';
  return (n.time_basis === 'Message retrieved from radio' ? 'Retrieved ' : 'Heard ')+age(Date.now()/1000-n.last_heard)+' ago';
}
function rangeLabel(n) { return n.range_km == null ? 'range unknown' : '~'+n.range_km.toFixed(1)+' km'+(n.range_reference === 'home' ? ' from home' : ''); }
function radioButton(n) {
  const button = node('button','nav-item node-item'+(selectedNode === n.id ? ' selected' : ''));
  button.type = 'button'; button.setAttribute('aria-pressed', String(selectedNode === n.id));
  if (state.connection.portable) button.dataset.radioId = n.id;
  const text = node('span','nav-text'), title = node('span','node-title');
  title.append(node('strong','',n.name));
  const kind = n.self ? '↔' : n.type === 2 ? '⇄' : n.identity === 'Channel name only' ? '#' : '✉';
  const kindLabel = n.self ? 'This radio · '+(state.connection.transport || 'Bluetooth') : n.type === 2 ? 'Repeater' : n.identity || 'Radio contact';
  const icon = node('span','nav-symbol radio-kind',kind); icon.setAttribute('aria-hidden','true');
  icon.title = kindLabel;
  button.append(icon);
  text.append(title);
  const observation = node('span','node-observation');
  const summary = state.conversations.find(c => c.conversation === n.conversation);
  const messageActivity = n.time_basis === 'Message retrieved from radio' || n.time_basis === 'LoRa message';
  const relay = state?.roof_activity;
  const inferred = n.id === relay?.id && relay.last_relay_seen && (!n.last_heard || relay.last_relay_seen > n.last_heard);
  if (n.self) observation.append(node('span','',state.connection.transport || 'Bluetooth'));
  else if (inferred) observation.append(ageCue(relay.last_relay_seen,'Relay seen (identity inferred)','~'));
  else if (n.last_heard) observation.append(ageCue(n.last_heard,n.time_basis === 'Message retrieved from radio' ? 'Retrieved from radio; actual reception time unknown' : 'Heard over LoRa','',n.conversation,messageActivity ? summary?.latest_id : 0));
  else observation.append(node('span','',state.connection.portable && n.public_key ? 'Saved' : 'Not heard'));
  text.append(observation); button.append(text);
  if (summary && summary.latest_id > (seen[n.conversation] || 0) && n.conversation !== selected) button.append(node('span','unread','•'));
  button.title = [n.name,kindLabel,...n.badges,heardLabel(n)].join(' · ')+'. Select for details.';
  button.setAttribute('aria-label',button.title);
  button.addEventListener('click', () => {
    choose(n.conversation || 'node:'+n.id, n.id);
  });
  return button;
}
function renderNodeDetails() {
  const panel = $('node-details'), n = state?.nodes?.find(n => n.id === selectedNode);
  panel.hidden = !n || view === 'map';
  if (!n) { delete panel.dataset.nodeId; return; }
  // Keep the disclosure controls in place across live updates so keyboard focus
  // and the user's expanded/collapsed choice are not reset by polling.
  if (panel.dataset.nodeId !== n.id) {
    const title = node('div','node-detail-title');
    const toggle = node('button','node-detail-toggle'); toggle.type='button';
    const body = node('div','node-detail-body'); body.id='node-detail-body'; body.hidden=true;
    toggle.setAttribute('aria-expanded','false'); toggle.setAttribute('aria-controls',body.id);
    toggle.addEventListener('click', () => {
      body.hidden = !body.hidden;
      toggle.setAttribute('aria-expanded',String(!body.hidden));
    });
    const close = node('button','quiet','Close'); close.type='button';
    close.addEventListener('click', () => {
      if (selected.startsWith('node:')) choose(lastConversation);
      else {selectedNode=null;saveSelection();renderNodeDetails();renderNav();}
    });
    title.append(toggle,close); panel.replaceChildren(title,body); panel.dataset.nodeId=n.id;
  }
  panel.querySelector('.node-detail-toggle').textContent = 'Radio details · '+n.name;
  const facts = [['Last heard',heardLabel(n)],['Observed hops',n.hops ?? 'Unknown'],['Distance',rangeLabel(n)]];
  if (n.badges.length) facts.push(['Activity',n.badges.join(' · ')]);
  if (n.type === 2) facts.push(['Type','Repeater']);
  const roof = n.id === state?.roof_activity?.id ? state.roof_activity : null;
  if (roof?.last_relay_seen) facts.push(['Relay activity',new Date(roof.last_relay_seen*1000).toLocaleString()]);
  if (n.snr != null) facts.push(['SNR',n.snr+' dB']);
  if (n.rssi != null) facts.push(['RSSI',n.rssi+' dBm']);
  const readings = node('dl','node-readings');
  for (const [label,value] of facts) {
    const row = node('div'); row.append(node('dt','',label),node('dd','',value)); readings.append(row);
  }
  const notes = [];
  if (roof?.last_relay_seen) notes.push('The roof’s short relay ID appeared in a received path. Identity is inferred; this does not confirm a return path, physical location or external power.');
  if (n.last_heard) notes.push(n.time_basis+': '+new Date(n.last_heard*1000).toLocaleString()+'.');
  if (n.time_basis === 'Message retrieved from radio') notes.push('Actual RF reception time is unknown; this message may have been queued.');
  if (n.identity) notes.push(n.identity+'. Channel sender names are self-reported and are not linked to a radio identity.');
  if (n.hops != null) notes.push('This is the last observed path, not a guaranteed route back.');
  if (n.range_km != null) notes.push(n.range_reference === 'home'
    ? 'Straight-line distance from your privately saved home location to this radio’s reported position, not radio coverage. Its position may be old. Your home location stays in this app and is not sent to the radio.'
    : 'Distance estimate from reported positions, not coverage. GPS fix ages are unknown.');
  else if (n.range_reference === 'home' && !n.self) notes.push('No usable position received over LoRa for this node. Your home reference is saved locally.');
  if (!n.can_message && !n.conversation) notes.push(n.self ? 'Your connected radio.' : n.type === 2 ? 'Repeater; not an ordinary direct-message endpoint.' : 'Direct messaging is not available for this radio.');
  const content = [readings,node('p','muted',notes.join(' '))];
  if (n.public_key) content.push(node('p','node-public-key','Radio key: '+n.public_key));
  panel.querySelector('.node-detail-body').replaceChildren(...content);
}
function renderNav() {
  const filter = $('filter-radios').value.trim().toLowerCase();
  const key = JSON.stringify([filter,state.connection.transport,state.channels,state.nodes,state.roof_activity,state.conversations,selected,selectedNode,seen,Math.floor(Date.now()/1000/15)]);
  if (key === navKey) return; navKey = key;
  const focusedRadio = state.connection.portable && document.activeElement?.dataset?.radioId;
  if (state.connection.portable) {
    $('contact-label').textContent = 'Contacts & senders';
    $('contacts').setAttribute('aria-label','Saved contacts and message senders');
  }
  $('channels').replaceChildren(...state.channels.map(c => navButton(c.id,c.name,c.private ? 'Private group' : 'Community channel',c.private ? '⌂' : '#')));
  const radios = (state.nodes || []).filter(n => !filter || n.name.toLowerCase().includes(filter) || n.public_key?.toLowerCase().includes(filter));
  const own = radios.filter(n => n.own);
  const peers = radios.filter(n => !n.own).sort((a,b) => (b.last_heard || 0)-(a.last_heard || 0) || a.name.localeCompare(b.name));
  $('owned-nodes').replaceChildren(...own.map(radioButton));
  $('owned-count').textContent = own.length;
  $('contacts').replaceChildren(...(peers.length ? peers.map(radioButton) : [node('p','no-nodes',filter ? 'No other radios match.' : 'Listening for radios and messages…')]));
  $('contact-count').textContent = peers.length;
  if (focusedRadio) {
    const match = Array.from(document.querySelectorAll('.node-item')).find(el=>el.dataset.radioId===focusedRadio);
    match?.focus({preventScroll:true});
  }
}
function choose(id, nodeId=null) {
  $('directory-toggle').setAttribute('aria-expanded','false');
  earlierContexts.clear();
  view = view === 'map' && nodeId ? 'map' : 'messages';
  selectedNode = nodeId;
  drafts[selected] = $('message').value;
  selected = id; limit = 100; renderKey = ''; rows = [];
  alertPageEnd = 0; $('alert-jump').hidden = true;
  if (!id.startsWith('node:')) lastConversation = id;
  saveSelection();
  $('message').value = drafts[id] || '';
  updateTitle(); renderNav(); renderNodeDetails(); renderMessages(); updateComposer(); showError(''); poll(true);
  if (view === 'map') radioMap.focusNode(nodeId);
}
function saveSelection() {
  // Per-tab storage survives reload without making other open tabs switch chats.
  try {sessionStorage.setItem(storageKey('oak-selection'),JSON.stringify({selected,selectedNode,lastConversation}));} catch (_) {}
}
function restoreSelection() {
  try {
    const saved=JSON.parse(sessionStorage.getItem(storageKey('oak-selection')) || 'null');
    const validId=id=>typeof id === 'string' && id.length<=512 && /^(?:channel:\d+|dm:.+|node:.+)$/.test(id);
    if (!saved || !validId(saved.selected)) return;
    selected=saved.selected;
    selectedNode=selected.startsWith('node:') ? selected.slice(5) :
      typeof saved.selectedNode === 'string' && saved.selectedNode.length<=512 ? saved.selectedNode : null;
    lastConversation=selected.startsWith('node:') ?
      (validId(saved.lastConversation) && !saved.lastConversation.startsWith('node:') ? saved.lastConversation : 'channel:1') : selected;
  } catch (_) {}
}
function updateTitle() {
  const mapView = view === 'map';
  $('directory-name').textContent = mapView ? 'Radios' : selectedNode ? (state?.nodes?.find(n=>n.id===selectedNode)?.name || 'Radio details') : conversationName(selected);
  document.body.classList.toggle('map-active', mapView);
  $('view-messages').setAttribute('aria-pressed', String(!mapView));
  $('view-map').setAttribute('aria-pressed', String(mapView));
  $('map-view').hidden = !mapView;
  $('messages').hidden = mapView;
  $('find-bar').hidden = mapView || selected.startsWith('node:') || $('find-messages').getAttribute('aria-expanded') !== 'true';
  $('find-messages').hidden = selected.startsWith('node:');
  $('text-size').hidden = selected.startsWith('node:');
  $('latest').hidden = mapView || !!query || !!alertPageEnd || nearLatest() || selected.startsWith('node:');
  if (mapView) {
    $('reply-guide').hidden = true; $('alert-jump').hidden = true;
    $('composer').hidden = true; $('export').hidden = true;
    $('search-banner').hidden = true; $('node-details').hidden = true;
    $('conversation-name').textContent = 'Radio map';
    $('conversation-icon').textContent = '◎';
    $('conversation-description').textContent = 'Heard over LoRa · your roof location stays local';
    return;
  }
  const detailsOnly = selected.startsWith('node:');
  $('composer').hidden = detailsOnly;
  $('export').hidden = detailsOnly;
  $('search-banner').hidden = detailsOnly || !query;
  if (detailsOnly) {
    const radio = state?.nodes?.find(n => n.id === selectedNode);
    $('conversation-name').textContent = radio?.name || 'Radio details';
    $('conversation-icon').textContent = '⌂';
    $('conversation-description').textContent = radio?.self ? 'Your connected radio' : 'Radio details';
    return;
  }
  const channel = (state?.channels || []).find(c => c.id === selected);
  const direct = selected.startsWith('dm:');
  $('conversation-name').textContent = conversationName(selected);
  if (state?.connection.syncing && !channel && !direct) {
    $('composer').dataset.audience = '';
    $('conversation-icon').textContent = '#';
    $('conversation-description').textContent = 'Saved history';
    $('audience').textContent = 'Draft only';
    $('message').placeholder = 'Draft a message…';
    return;
  }
  $('composer').dataset.audience = direct ? 'direct' : channel?.private ? 'private' : 'public';
  $('conversation-icon').textContent = direct ? '↗' : channel?.private ? '⌂' : '#';
  $('conversation-description').textContent = direct ? 'Direct message' : channel?.private ? 'Private channel' : 'Public channel';
  $('audience').textContent = direct ? 'Direct to '+conversationName(selected) : channel?.private ? 'Private · key holders only' : 'Public · anyone nearby can read';
  $('message').placeholder = 'Message '+conversationName(selected)+'…';
}
function age(seconds) { if (seconds < 60) return Math.max(0,Math.floor(seconds))+'s'; if (seconds < 3600) return Math.floor(seconds/60)+'m'; return Math.floor(seconds/3600)+'h '+Math.floor(seconds%3600/60)+'m'; }
function renderRoofStatus(available=true) {
  const roof = state?.roof_activity, stamp = roof?.last_relay_seen;
  $('roof-status').hidden = !roof;
  const elapsed = stamp ? Date.now()/1000-stamp : null;
  // "Recent" describes a received observation, not a live connection or power test.
  const recent = available && state?.connection.phase === 'connected' && elapsed != null && elapsed >= 0 && elapsed < 15*60;
  $('roof-status').className = 'roof-status'+(recent ? ' recent' : '');
  $('roof-status-title').textContent = (roof?.name || 'Repeater')+' · '+(!available ? 'Status unavailable' : stamp ? 'Relay ~'+relativeAge(stamp).text+(state?.connection.phase !== 'connected' ? ' · paused' : '') : 'Not heard');
  $('roof-status-note').textContent = stamp
    ? 'Relay seen '+age(elapsed)+' ago · '+(roof.last_adjacent_seen === stamp ? 'Heard by this radio' : 'Seen in a received route')+' · identity inferred. Power source unknown.'
    : (available && state?.connection.phase === 'connected' ? 'Listening for its relay ID.' : 'Live listening is paused.')+' No observation does not mean the roof is off.';
}
function renderState() {
  const connection = state.connection, connected = connection.phase === 'connected';
  const subtitle = document.querySelector?.('.radio-subtitle');
  if (subtitle) subtitle.textContent = [state.radio.model, connection.transport || 'Bluetooth'].filter(Boolean).join(' · ');
  $('radio-name').textContent = state.radio.name || 'Radio';
  const pill = $('connection-pill'); pill.className = 'connection-pill '+connection.phase;
  pill.lastElementChild.textContent = connected ? 'Connected over '+(connection.transport || 'Bluetooth') : connection.phase === 'connecting' ? 'Connecting…' : 'Disconnected';
  $('connection-button').hidden = !!connection.portable && !connected;
  $('clock-check').hidden = !state.clock_check || !connected || !!connection.syncing;
  if (connection.portable) $('channel-form').parentElement.hidden = !!connection.syncing;
  if (!connected) $('clock-result').textContent = '';
  $('connection-button').textContent = connection.desired ? (connection.phase === 'connecting' ? 'Cancel connection' : 'Disconnect radio') : 'Connect radio';
  $('composer').dataset.offline = String(!connected);
  const banner = $('connection-banner'); banner.className = 'banner'+(connected ? ' connected' : '');
  banner.hidden = connected;
  banner.textContent = connected ? '' : connection.error || (connection.phase === 'connecting' ? 'Connecting to radio…' : 'Disconnected · saved chats available');
  renderRoofStatus();
  const core = state.stats.core || {}, packets = state.stats.packets || {}, radio = state.stats.radio || {};
  $('battery').textContent = core.battery_mv ? (core.battery_mv/1000).toFixed(2)+' V' : '—';
  $('uptime').parentElement.hidden = core.uptime_secs == null;
  $('uptime').textContent = core.uptime_secs != null ? age(core.uptime_secs) : '—';
  $('rx').textContent = packets.recv ?? '—'; $('tx').textContent = packets.sent ?? '—';
  $('snr').textContent = radio.last_snr != null ? radio.last_snr+' dB' : '—';
  $('stats-age').textContent = state.updated_at ? (connected ? 'Updated ' : 'Last reading ')+age(Date.now()/1000-state.updated_at)+' ago' : 'Waiting for the radio';
  if (state.radio.radio_freq) $('frequency').replaceChildren(document.createTextNode(state.radio.radio_freq.toFixed(3)+' '),node('small','','MHz'));
  $('profile').textContent = [state.radio.scope || '', (state.radio.radio_bw ?? '?')+' kHz','SF'+(state.radio.radio_sf ?? '?'),'CR'+(state.radio.radio_cr ?? '?')].join(' · ');
  $('firmware').textContent = state.radio.firmware || '—';
  $('refresh').disabled = !connected || !!connection.syncing;
  renderNav(); renderNodeDetails(); updateTitle(); updateComposer();
}
function senderColorClass(name) {
  const value = name.trim().toLowerCase();
  let hash = 2166136261;
  for (let i=0; i<value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  // Keep existing hues stable; separate hash bits choose saturation and lightness.
  return 'sender-color-'+((hash >>> 0) % 24)+' sender-saturation-'+((hash >>> 8) % 16)+' sender-lightness-'+((hash >>> 16) % 16);
}
function messageMentions(text) {
  const mentions = /(^|[\s(])(@\[[^\]\r\n]+\]|@[\p{L}\p{N}_][\p{L}\p{N}_-]*)/gu;
  const found = []; let match;
  while ((match = mentions.exec(text))) {
    const name = (match[2].startsWith('@[') ? match[2].slice(2,-1) : match[2].slice(1)).trim();
    if (name) found.push({name,token:match[2],start:match.index+match[1].length,end:match.index+match[0].length});
  }
  return found;
}
function messageSenderName(message) {
  return message.direction === 'out' ? (state?.radio.name || 'Radio') : message.conversation.startsWith('dm:') ? contactName(message.sender) : message.sender;
}
function readBlockRules() {
  try {
    const saved = localStorage.getItem(storageKey('oak-block-rules'));
    if (saved === null) return [];
    const rules = JSON.parse(saved);
    if (!Array.isArray(rules)) return [];
    return rules.filter(rule=>rule && typeof rule.name === 'string' && rule.name.trim() && ['acks','all'].includes(rule.mode))
      .map(rule=>({name:rule.name.trim(),mode:rule.mode}));
  } catch (_) {return [];}
}
function isAutoAcknowledgement(text) {
  // Match only a complete signal-report template, never a conversational reply
  // that happens to mention "ack", SNR or hops.
  return /^\s*(?:(?:@\[[^\]\r\n]+\]|@[\p{L}\p{N}_][\p{L}\p{N}_-]*)\s*,?\s*)?ack:\s*SNR\s+[+-]?\d+(?:\.\d+)?\s*dB,\s*RSSI\s+[+-]?\d+(?:\.\d+)?\s*dBm,\s*\d+\s+hops?(?:\s+via\s+[a-f\d]+(?:\s*,\s*[a-f\d]+)*)?\s*$/iu.test(text);
}
function isBlockedMessage(message) {
  if (message.direction !== 'in' || !message.conversation.startsWith('channel:')) return false;
  const name = message.sender.trim().toLowerCase();
  return blockRules.some(rule=>rule.name.toLowerCase() === name && (rule.mode === 'all' || isAutoAcknowledgement(message.text)));
}
function setBlockRule(name, mode) {
  name = name.trim();
  if (!name || !['acks','all','remove'].includes(mode)) return;
  const next = blockRules.filter(rule=>rule.name.toLowerCase() !== name.toLowerCase());
  if (mode !== 'remove') next.push({name,mode});
  try {localStorage.setItem(storageKey('oak-block-rules'),JSON.stringify(next));}
  catch (_) {showError('Could not save the block list in this browser.');return;}
  blockRules = next;
  earlierContexts.clear();
  renderBlockList();renderMessages();
}
function blockModeSelect(mode) {
  const select = node('select');
  for (const [value,label] of [['acks','Auto acknowledgements only'],['all','All messages']]) {
    const option = node('option','',label);option.value=value;select.append(option);
  }
  select.value=mode;
  return select;
}
function renderBlockList() {
  const entries = blockRules.map(rule=>{
    const row = node('div','block-entry'), name = node('strong','',rule.name);
    const mode = blockModeSelect(rule.mode);mode.setAttribute('aria-label','Hide messages from '+rule.name);
    mode.addEventListener('change',()=>setBlockRule(rule.name,mode.value));
    const remove = node('button','quiet','×');remove.type='button';
    remove.title='Unblock '+rule.name;remove.setAttribute('aria-label',remove.title);
    remove.addEventListener('click',()=>setBlockRule(rule.name,'remove'));
    row.append(name,remove,mode);return row;
  });
  $('block-list').replaceChildren(...entries);
  $('block-count').textContent=String(blockRules.length);
}
function leadingRecipient(message) {
  const mentions = messageMentions(message.text);
  if (!mentions.length || mentions[0].start !== message.text.search(/\S/)) return null;
  const names = new Set(mentions.map(mention=>mention.name.toLowerCase()));
  return names.size === 1 ? mentions[0].name.toLowerCase() : null;
}
function replyLinks(messages) {
  const links = new Map();
  const roots = new Map();
  if (!selected.startsWith('channel:') || query) return links;
  for (let i=0; i<messages.length; i++) {
    const message = messages[i], recipient = leadingRecipient(message);
    const sender = messageSenderName(message).trim().toLowerCase();
    if (message.conversation !== selected || !recipient || recipient === sender || !message.received_at) continue;
    roots.set(message.id,i);
    // Nest only compact, active exchanges. Late replies stay in arrival order
    // with expandable history, rather than disappearing into an old thread.
    for (let j=i-1; j>=Math.max(0,i-40); j--) {
      const parent = messages[j];
      if (parent.conversation !== message.conversation || messageSenderName(parent).trim().toLowerCase() !== recipient) continue;
      const gap = message.received_at-parent.received_at;
      const rootIndex = roots.get(parent.id) ?? j;
      const rootAge = message.received_at-messages[rootIndex].received_at;
      const parentMentions = messageMentions(parent.text);
      if (parent.received_at && gap >= 0 && rootAge >= 0 && rootAge <= 60*60 && i-rootIndex <= 8 && (!parentMentions.length || leadingRecipient(parent) === sender)) {
        links.set(message.id,parent); roots.set(message.id,rootIndex);
      }
      break;
    }
  }
  return links;
}
function contextMatches(candidate, message, recipient) {
  if (isBlockedMessage(candidate)) return false;
  if (candidate.conversation !== message.conversation || candidate.id >= message.id) return false;
  const sender = messageSenderName(candidate).trim().toLowerCase();
  return sender === recipient || (sender === messageSenderName(message).trim().toLowerCase() && leadingRecipient(candidate) === recipient);
}
function paintEarlierContext(entry, body) {
  const fragments = [];
  const items = (entry.items.length ? entry.items : entry.preview || []).filter(message=>!isBlockedMessage(message));
  if (items.length) {
    for (const message of items.slice().reverse()) {
      const card = node('div','context-message '+senderColorClass(messageSenderName(message)));
      const header = node('div','message-meta');
      header.append(node('strong','',messageSenderName(message)),ageCue(message.received_at,'Saved on this computer','',message.conversation,message.id));
      const text = messageBubble(message.text,messageSenderName(message)); text.className='message-text';
      card.append(header,text); fragments.push(card);
    }
  }
  if (entry.loading) fragments.push(node('p','context-note','Looking in saved messages…'));
  if (entry.error) fragments.push(node('p','context-note',entry.error));
  if (!entry.loading && entry.error && !entry.done) {
    const retry = node('button','quiet context-retry','Retry');
    retry.type='button';retry.addEventListener('click',()=>loadEarlierContext(entry));fragments.push(retry);
  }
  body.replaceChildren(...fragments);
}
function updateContextStack(entry, deck) {
  const count = (entry.items.length ? entry.items : entry.preview || []).length;
  deck.dataset.stack = count > 1 ? 'many' : 'one';
  const summary = deck.querySelector('.message-summary');
  summary.title = (deck.dataset.open === 'true' ? 'Collapse context. ' : 'Expand context. ')+count+' known earlier message'+(count === 1 ? '' : 's')+'. Reply links are inferred from @mentions.';
  summary.setAttribute('aria-expanded',String(deck.dataset.open === 'true'));
}
function refreshEarlierContext(entry) {
  // A changed block rule or conversation discards pending context results.
  if (earlierContexts.get(entry.key) !== entry) return;
  const panel=$('messages'), viewport=panel.getBoundingClientRect();
  for (const deck of panel.querySelectorAll('[data-context-key]')) {
    if (deck.dataset.contextKey !== entry.key) continue;
    const summary=deck.querySelector('.message-summary'), before=summary.getBoundingClientRect();
    const keepReply=deck.dataset.open === 'true' && before.top>=viewport.top && before.bottom<=viewport.bottom;
    paintEarlierContext(entry,deck.querySelector('.context-body'));updateContextStack(entry,deck);
    if (keepReply) panel.scrollTop+=summary.getBoundingClientRect().top-before.top;
  }
}
async function loadEarlierContext(entry) {
  if (entry.loading || entry.done) return;
  entry.loading=true;entry.error='';refreshEarlierContext(entry);
  const target = entry.items.length+3;
  try {
    // Read only saved local history. At most 500 records per explicit expansion;
    // Preserve the cursor so a failed lookup can retry without repeating matches.
    for (let page=0;page<5 && !entry.done && entry.items.length<target;page++) {
      const history = await api('/api/messages?conversation='+encodeURIComponent(entry.message.conversation)+'&before='+entry.before+'&limit=100');
      const candidates = history.messages.slice().reverse();
      if (!candidates.length) {entry.done=true;break;}
      let scanned=0;
      for (const candidate of candidates) {
        if (candidate.id >= entry.before) throw new Error('Could not advance through saved history.');
        entry.before=candidate.id;scanned++;
        if (contextMatches(candidate,entry.message,entry.recipient)) entry.items.push(candidate);
        if (entry.items.length>=target) break;
      }
      if ((candidates.length<100 && scanned===candidates.length) || entry.before<=1) entry.done=true;
    }
  } catch (err) {entry.error=err.message;}
  finally {entry.loaded=true;entry.loading=false;refreshEarlierContext(entry);}
}
function earlierContext(message, openContexts, content) {
  if (!message.conversation.startsWith('channel:')) return null;
  const recipient = leadingRecipient(message);
  if (!recipient || recipient === messageSenderName(message).trim().toLowerCase()) return null;
  const key=message.conversation+':'+message.id;
  let entry=earlierContexts.get(key);
  if (!entry) {
    entry={key,message,recipient,before:message.id,items:[],loading:false,loaded:false,done:false,error:''};
    earlierContexts.set(key,entry);
  }
  entry.preview=rows.filter(candidate=>contextMatches(candidate,message,recipient)).slice(-3).reverse();
  // A mention alone is not evidence that there are cards to expand.
  if (!entry.items.length && !entry.preview.length) return null;
  const deck=node('div','context-deck');deck.dataset.contextKey=key;
  deck.dataset.open=String(openContexts.has(key));
  const body=node('div','context-body');body.id='context-'+message.id;
  body.hidden=deck.dataset.open !== 'true';
  body.setAttribute('aria-label','Possible earlier context; exact reply unknown');
  paintEarlierContext(entry,body);
  // Put history before the reply in actual DOM order, not just a visual reorder.
  deck.append(body,content);
  const summary=content.querySelector('summary');
  summary.setAttribute('aria-controls',body.id);
  updateContextStack(entry,deck);
  summary.addEventListener('click',event=>{
    event.preventDefault();
    const panel=$('messages'), top=summary.getBoundingClientRect().top;
    deck.dataset.open=String(deck.dataset.open !== 'true');body.hidden=deck.dataset.open !== 'true';
    updateContextStack(entry,deck);
    panel.scrollTop+=summary.getBoundingClientRect().top-top;
    if (!body.hidden && !entry.loaded) return loadEarlierContext(entry);
  });
  const info=node('button','message-info','⋯');info.type='button';
  info.title='Message details';info.setAttribute('aria-label','Message details');
  info.setAttribute('aria-expanded',String(content.open));
  info.addEventListener('click',event=>{
    event.preventDefault();event.stopPropagation();content.open=!content.open;
    info.setAttribute('aria-expanded',String(content.open));
  });
  content.querySelector('.message-meta').append(info);
  return deck;
}
function appendMatch(el, text) {
  if (!query) {el.append(text);return;}
  const match = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g,'\\$&'),'giu');
  let start = 0;
  for (const hit of text.matchAll(match)) {
    el.append(text.slice(start,hit.index),node('mark','',hit[0]));
    start = hit.index+hit[0].length;
  }
  el.append(text.slice(start));
}
function messageBubble(text, senderName) {
  const bubble = node('span','bubble '+senderColorClass(senderName));
  let end = 0;
  for (const mention of messageMentions(text)) {
    const tag = node('span','message-mention '+senderColorClass(mention.name));
    appendMatch(tag,mention.token);
    appendMatch(bubble,text.slice(end,mention.start));
    bubble.append(tag);
    end = mention.end;
  }
  appendMatch(bubble,text.slice(end));
  return bubble;
}
function messageMapMatch(message, data) {
  // Never promote a channel name to an authenticated identity or route.
  const radios = [...data.nodes,...data.unlocated].filter(n => /^[a-f0-9]{64}$/i.test(n.id));
  const sender = message.sender.trim().toLowerCase();
  const inferred = message.conversation.startsWith('channel:');
  const matches = radios.filter(n => inferred ? n.name.trim().toLowerCase() === sender :
    /^[a-f0-9]{12,64}$/i.test(sender) && n.id.toLowerCase().startsWith(sender));
  if (matches.length !== 1) return {reason:matches.length ? 'Sender location ambiguous: multiple radios match.' : 'Sender location unknown.'};
  const radio = matches[0];
  if (!radio.position) return {reason:'Sender location unknown: no reported map position.'};
  return {radio,inferred};
}
function messageMapRange(radio, data) {
  const home = data.nodes.find(n => n.position_basis === 'Private roof reference');
  const origin = home?.position || data.topology?.receiver?.position;
  if (!origin || !radio.position) return '';
  const [lat1,lon1,lat2,lon2] = [...origin,...radio.position].map(value => value*Math.PI/180);
  const delta = lon2-lon1;
  const h = Math.sin((lat2-lat1)/2)**2+Math.cos(lat1)*Math.cos(lat2)*Math.sin(delta/2)**2;
  const km = 6371*2*Math.asin(Math.sqrt(Math.min(1,Math.max(0,h))));
  const bearing = (Math.atan2(Math.sin(delta)*Math.cos(lat2),
    Math.cos(lat1)*Math.sin(lat2)-Math.sin(lat1)*Math.cos(lat2)*Math.cos(delta))*180/Math.PI+360)%360;
  const direction = ['N','NE','E','SE','S','SW','W','NW'][Math.round(bearing/45)%8];
  return (km < 0.05 ? '<0.1 km' : direction+' · ~'+km.toFixed(1)+' km')+(home ? ' from home' : ' from receiver');
}
async function showMessageOnMap(id) {
  $('directory-toggle').setAttribute('aria-expanded','false');
  selectedNode=id; view='map'; updateTitle(); renderNav(); showError('');
  // Keep the conversation, search, draft and expanded message in place.
  try {
    await radioMap.open();
    if (view === 'map' && selectedNode === id) radioMap.focusNode(id);
  } catch (err) {showError('Map unavailable. '+err.message);}
}
let messageMapLookup = null;
async function renderMessageLocation(message, panel) {
  panel.replaceChildren(node('span','','Looking up sender location…'));
  try {
    // Share concurrent disclosure lookups; use fresh local observations on reopening.
    if (!messageMapLookup) messageMapLookup=api('/api/map').finally(()=>{messageMapLookup=null;});
    const data = await messageMapLookup;
    const match = messageMapMatch(message,data);
    if (!match.radio) {panel.replaceChildren(node('span','',match.reason));return;}
    const range = messageMapRange(match.radio,data);
    const button = node('button','quiet message-map-link','Show on map'+(range ? ' · '+range : ''));
    button.type='button';
    button.setAttribute('aria-label','Show '+match.radio.name+' on map'+(range ? ' · '+range : ''));
    button.addEventListener('click',()=>showMessageOnMap(match.radio.id));
    const notes = [];
    if (match.inferred) notes.push('Name match only (inferred)');
    notes.push(match.radio.position_observed_at ? 'Position received '+new Date(match.radio.position_observed_at*1000).toLocaleString() : 'Position age unknown');
    notes.push('Reported position may be old; distance is straight-line.');
    panel.replaceChildren(button,node('span','message-location-note',notes.join(' · ')));
  } catch (_) {panel.replaceChildren(node('span','','Sender location unavailable. Close and reopen details to retry.'));}
}
function replyTo(message) {
  if (message.conversation !== selected || view !== 'messages') return;
  const field = $('message'), name = messageSenderName(message).trim();
  if (!name || /[\]\r\n]/.test(name)) return;
  const prefix = '@['+name+'] ';
  if (!field.value.startsWith(prefix)) {
    field.value = prefix+field.value;
    field.dispatchEvent(new Event('input'));
  }
  if (query) closeSearch();
  field.focus();
  field.setSelectionRange(field.value.length,field.value.length);
}
function deliveryLabel(status) {
  if (status?.startsWith('Accepted by radio')) return 'Accepted by radio';
  if (status === 'Acknowledged by recipient') return 'Acknowledged';
  if (status === 'Awaiting acknowledgement') return 'Awaiting ack';
  if (/unconfirmed/i.test(status)) return 'Unconfirmed';
  return status;
}
function renderMessages() {
  const visibleRows = rows.filter(message=>!isBlockedMessage(message));
  const key = JSON.stringify([rows,selected,query,limit,blockRules,state?.connection?.syncing]);
  const replies = replyLinks(visibleRows);
  $('reply-guide').hidden = view !== 'messages' || !replies.size;
  if (key === renderKey) {markViewedConversationRead();refreshMessageAges();return;}
  const panel = $('messages'); const wasBottom = nearLatest();
  if (query) $('search-banner').textContent = visibleRows.length+(rows.length >= limit ? '+' : '')+(visibleRows.length === 1 ? ' match' : ' matches');
  const openDetails = new Set(Array.from(panel.querySelectorAll('details[data-message-id][open]'), el => el.dataset.messageId));
  const openContexts = new Set(Array.from(panel.querySelectorAll('[data-context-key]')).filter(el=>el.dataset.open === 'true').map(el=>el.dataset.contextKey));
  const focusedMessage = panel.contains(document.activeElement) ? document.activeElement.closest('details[data-message-id]')?.dataset.messageId : null;
  const focusedContext = panel.contains(document.activeElement) ? document.activeElement.closest('[data-context-key]')?.dataset.contextKey : null;
  const first = !renderKey, oldTop = panel.scrollTop;
  const anchor = Array.from(panel.querySelectorAll('details[data-message-id]')).find(el => el.getBoundingClientRect().bottom > panel.getBoundingClientRect().top);
  const anchorId = anchor?.dataset.messageId, anchorTop = anchor?.getBoundingClientRect().top;
  renderKey = key;
  if (selected.startsWith('node:')) {
    const radio = state?.nodes?.find(n => n.id === selectedNode);
    const empty = node('div','empty');
    empty.append(node('h3','',radio?.self ? 'Your radio connection' : 'Radio details'),
      node('p','',radio?.self ? 'Choose a channel or another messaging radio to read and send messages through '+radio.name+'.' : 'This radio has no chat conversation. Choose a channel or a messaging radio from the sidebar.'));
    panel.replaceChildren(empty);
    return;
  }
  const fragments = [];
  if (rows.length >= limit && limit < 500) {
    const older = node('button','older','Load earlier messages'); older.addEventListener('click',()=> {limit = Math.min(500,limit+100);poll(true);}); fragments.push(older);
  }
  if (rows.length && !visibleRows.length) {
    const empty = node('div','empty');empty.append(node('h3','','Messages hidden by your block list'));fragments.push(empty);
  } else if (!rows.length && !query && state?.connection?.syncing) {
    const empty = node('div','empty');
    empty.append(node('h3','','No saved messages'),node('p','','You can write a draft while your radio loads.'));
    fragments.push(empty);
  } else if (!rows.length) {
    const empty = node('div','empty'); empty.append(node('div','empty-icon',query ? '⌕' : '⌂'),node('h3','',query ? 'No matching messages' : 'A quiet channel, for now'),node('p','',query ? 'Try another word or clear the search.' : 'New messages appear here as your connected radio hears them.')); fragments.push(empty);
  }
  const parents = new Set(Array.from(replies.values(),message=>message.id));
  const replyContainers = new Map();
  let day = '';
  for (const message of visibleRows) {
    // Roots remain in local arrival order; replies attach to the original
    // parent below. Each message is rendered once, without a repeated quote.
    const parent = replies.get(message.id);
    const stamp = message.received_at;
    const date = stamp ? new Date(stamp*1000).toDateString() : 'unknown';
    if (!parent && date !== day) {
      const divider = node('div','day',dateLabel(stamp)); divider.dataset.dayStamp = String(stamp || 0);
      fragments.push(divider);day=date;
    }
    const outer = node('article','message '+(message.direction === 'out' ? 'out' : 'in'));
    const senderName = messageSenderName(message);
    const sender = message.direction === 'out' ? 'You' : senderName;
    const content = node('details','message-content'), summary = node('summary','message-summary'), meta = node('span','message-meta');
    content.dataset.messageId = String(message.id);
    content.open = openDetails.has(String(message.id));
    summary.title = 'Click for message details';
    const clock = ageCue(stamp,message.direction === 'in' ? 'Saved on this computer; radio may have queued this message' : 'Submitted on this computer','',message.conversation,message.id);
    const name = node('strong','',sender);
    meta.append(name,clock);
    if (stamp) {
      const at = new Date(stamp*1000);
      const local = node('time','message-time',at.toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}));
      local.dateTime = at.toISOString();
      local.title = (message.direction === 'out' ? 'Submitted ' : 'Saved ')+at.toLocaleString();
      meta.append(local);
    }
    const bubble = node('span','bubble '+senderColorClass(senderName));
    const body = messageBubble(message.text,senderName); body.className = 'message-text';
    bubble.append(meta,body);
    if (message.direction === 'out' && message.status) {
      const delivery = node('span','delivery',deliveryLabel(message.status));
      delivery.title = message.status;
      delivery.dataset.warning = String(/unconfirmed|failed|no acknowledgement/i.test(message.status) && !message.status.startsWith('Accepted by radio'));
      bubble.append(delivery);
    }
    summary.append(bubble);
    content.append(summary);
    const details = [message.status,(message.direction === 'in' ? 'Saved locally: ' : 'Submitted locally: ')+(stamp ? new Date(stamp*1000).toLocaleString() : 'unknown')];
    if (parent) details.push('Likely reply to '+messageSenderName(parent).trim()+' (inferred from @mentions)');
    if (message.direction === 'in') {
      details.push('Sender-reported time (unverified): '+(message.timestamp ? new Date(message.timestamp*1000).toLocaleString() : 'unknown'));
      if (message.snr != null) details.push('SNR '+message.snr+' dB');
      if (message.hops != null) details.push(message.hops+' observed relay'+(message.hops === 1 ? '' : 's'));
    }
    content.append(node('div','message-note',details.join(' · ')));
    if (message.direction === 'in') {
      const location = node('div','message-location');
      content.append(location);
      content.addEventListener('toggle',()=>{if (content.open) renderMessageLocation(message,location);});
      if (content.open) renderMessageLocation(message,location);
    }
    if (message.direction === 'in' && message.conversation.startsWith('channel:')) {
      const actions = node('div','message-block-actions');
      for (const [mode,label] of [['acks','Hide auto acknowledgements'],['all','Block sender']]) {
        const button=node('button','quiet',label);button.type='button';
        button.title=label+' from '+senderName;
        button.addEventListener('click',()=>setBlockRule(senderName,mode));actions.append(button);
      }
      content.append(actions);
    }
    const copy = node('button','quiet copy-message','Copy text');
    copy.type = 'button';
    copy.addEventListener('click',async()=>{
      try {await navigator.clipboard.writeText(message.text);copy.textContent='Copied';}
      catch (_) {copy.textContent='Copy unavailable';}
      setTimeout(()=>{copy.textContent='Copy text';},1800);
    });
    content.append(copy);
    if (query) {
      const locate = node('button','quiet locate-message','View in chat');
      locate.type = 'button';
      locate.addEventListener('click',()=>{
        if (!query || selected !== message.conversation) return;
        alertPageEnd = message.id;
        closeSearch();
      });
      content.append(locate);
    }
    const history = parent ? null : earlierContext(message,openContexts,content);
    if (history) outer.className+=' has-history';
    outer.append(history || content);
    if (message.direction === 'in' && selected.startsWith('channel:') && senderName.trim() && !/[\]\r\n]/.test(senderName)) {
      const reply = node('button','reply-button','↩');
      reply.type = 'button';
      reply.title = 'Reply to '+senderName+' in '+conversationName(selected);
      reply.setAttribute('aria-label',reply.title);
      reply.addEventListener('click',()=>replyTo(message));
      outer.append(reply);
    }
    let branch = outer;
    if (parent || parents.has(message.id)) {
      branch = node('div','message-thread'); branch.append(outer);
      if (parents.has(message.id)) {
        const children = node('div','thread-replies'); branch.append(children);
        replyContainers.set(message.id,children);
      }
    }
    if (parent && replyContainers.has(parent.id)) replyContainers.get(parent.id).append(branch);
    else fragments.push(branch);
  }
  panel.replaceChildren(...fragments);
  if (focusedMessage) {
    const message = Array.from(panel.querySelectorAll('details[data-message-id]')).find(el => el.dataset.messageId === focusedMessage);
    message?.querySelector('summary').focus({preventScroll:true});
  }
  if (focusedContext) {
    const context = Array.from(panel.querySelectorAll('[data-context-key]')).find(el=>el.dataset.contextKey===focusedContext);
    context?.querySelector('.message-summary').focus({preventScroll:true});
  }
  if (first && alertPageEnd) panel.querySelector('details[data-message-id="'+alertPageEnd+'"]')?.scrollIntoView({block:'center'});
  else if (first || (wasBottom && !focusedContext)) panel.scrollTop = panel.scrollHeight;
  else {
    const kept = Array.from(panel.querySelectorAll('details[data-message-id]')).find(el => el.dataset.messageId === anchorId);
    panel.scrollTop = oldTop;
    if (kept) panel.scrollTop += kept.getBoundingClientRect().top-anchorTop;
  }
  markViewedConversationRead();
}
function updateComposer() {
  const length = enc.encode($('message').value).length, max = state?.max_message_bytes || 140;
  $('byte-count').textContent = length+' / '+max+' bytes'; $('byte-count').classList.toggle('over-limit',length>max);
  $('byte-meter').max = max;
  $('byte-meter').value = Math.min(length,max);
  $('byte-meter').className = length > max ? 'exceeded' : length >= max*.85 ? 'nearly-full' : '';
  $('message').setAttribute('aria-invalid',String(length>max));
  const validDest = state?.channels.some(c => c.id === selected) || state?.contacts.some(c => 'dm:'+c.public_key === selected && c.type === 1);
  $('send').title = state?.connection.syncing ? 'Wait for radio setup to finish' : !validDest ? 'Select a messaging radio or channel' : state.connection.phase !== 'connected' ? 'Connect your radio to send' : length>max ? 'Shorten the message by '+(length-max)+' bytes' : 'Send to '+conversationName(selected);
  $('send').disabled = busy || state?.connection.phase !== 'connected' || state.connection.syncing || !validDest || !$('message').value.trim() || length>max;
  $('send').firstChild.textContent = busy ? 'Sending… ' : 'Send ';
}
async function poll(force=false) {
  if (polling) {pollAgain = pollAgain || force;return;} polling = true;
  const conv = selected, requestedQuery = query, requestedView = view, requestedLimit = limit, requestedEnd = alertPageEnd;
  try {
    const before = requestedEnd ? '&before='+(requestedEnd+1) : '';
    const [next,history] = await Promise.all([
      api('/api/state'),
      requestedView === 'map' || conv.startsWith('node:') ? Promise.resolve({messages:[]}) :
        api('/api/messages?conversation='+encodeURIComponent(conv)+'&limit='+requestedLimit+'&q='+encodeURIComponent(requestedQuery)+before)
    ]);
    state = next;
    try { if (localStorage.getItem(storageKey('oak-block-rules')) === null && state.default_block_rules?.length) {
      localStorage.setItem(storageKey('oak-block-rules'),JSON.stringify(state.default_block_rules));
      blockRules=readBlockRules();renderBlockList();
    }} catch (_) {}
    renderState();
    if (view === 'map') {try {await radioMap.refresh();} catch(err) {showError('Map unavailable. '+err.message);}}
    if (view === 'messages' && requestedView === view && selected === conv &&
        requestedQuery === query && requestedLimit === limit && requestedEnd === alertPageEnd) {
      rows = history.messages; renderMessages();
      markViewedConversationRead();
    }
    try {await pollMessageNotifications();}
    catch (_) {$('notifications-status').textContent = 'Checking new message notifications failed; retrying automatically.';}
  } catch (err) {
    $('connection-banner').hidden = false;
    $('composer').dataset.offline = 'true';
    $('connection-banner').className = 'banner';
    $('connection-banner').textContent = 'Local service unavailable. '+err.message;
    $('clock-check').hidden = true;
    $('clock-result').textContent = '';
    if (state) state.connection.phase = 'disconnected';
    $('connection-pill').className = 'connection-pill';
    $('connection-pill').lastElementChild.textContent = 'Connection status unavailable';
    renderRoofStatus(false); updateComposer();
  } finally {polling = false;if (pollAgain) {pollAgain=false;await poll(true);}}
}
// Follow the end across keyboard, composer and viewport resizes only when already there.
if (typeof ResizeObserver !== 'undefined') {
  const panel = $('messages');
  let pinned = true;
  panel.addEventListener('scroll',()=>{ if (!panel.hidden) pinned=nearLatest(); },{passive:true});
  new ResizeObserver(()=>{
    if (panel.hidden || !panel.clientHeight || alertPageEnd) return;
    if (pinned) panel.scrollTop=panel.scrollHeight;
    markViewedConversationRead();
  }).observe(panel);
}
document.addEventListener('visibilitychange',markViewedConversationRead);
window.addEventListener('focus',markViewedConversationRead);
$('messages').addEventListener('scroll',markViewedConversationRead,{passive:true});
$('latest').addEventListener('click',()=>{
  $('messages').scrollTop = $('messages').scrollHeight;
  markViewedConversationRead();
  updateNotificationBadge();
});
$('alert-jump').addEventListener('click', () => {
  alertPageEnd = alertPageEnd ? 0 : Number($('alert-jump').value);
  renderKey = '';
  return poll(true);
});
$('composer').addEventListener('submit', async event => {
  event.preventDefault(); if ($('send').disabled) return;
  const conv = selected, text = $('message').value;
  if (!draftRequests[conv] || draftRequests[conv].text !== text) draftRequests[conv] = {conversation:conv,text,request_id:crypto.randomUUID()};
  const request = draftRequests[conv];
  try {sessionStorage.setItem(storageKey('oak-draft-requests'),JSON.stringify(draftRequests));} catch (_) {}
  busy = true; updateComposer(); showError('');
  try {
    const sent = await api('/api/messages',request);
    if (selected === conv && $('message').value === text) $('message').value = '';
    if (drafts[conv] === text) drafts[conv] = '';
    delete draftRequests[conv];
    try {sessionStorage.setItem(storageKey('oak-draft-requests'),JSON.stringify(draftRequests));} catch (_) {}
    try {sessionStorage.setItem(storageKey('oak-drafts'),JSON.stringify(drafts));} catch (_) {}
    if (sent.status.startsWith('Send unconfirmed')) showError('Delivery is uncertain. Check the conversation before resending.');
    if (selected === conv) alertPageEnd = 0;
    renderKey = ''; await poll(true);
  } catch (err) {showError(err.message);}
  finally {busy=false;updateComposer();}
});
$('message').addEventListener('input',()=> {drafts[selected]=$('message').value;try{sessionStorage.setItem(storageKey('oak-drafts'),JSON.stringify(drafts));}catch(_){}updateComposer();});
$('message').addEventListener('keydown',event=> {if(event.key==='Enter' && !event.shiftKey && !event.isComposing){event.preventDefault();$('composer').requestSubmit();}});
$('connection-button').addEventListener('click',async()=> {try {await api('/api/radio',{action:state?.connection.desired ? 'disconnect' : 'connect'});await poll(true);}catch(err){showError(err.message);}});
$('check-time').addEventListener('click',async()=>{
  const button = $('check-time'), output = $('clock-result');
  const key = state?.radio.public_key;
  button.disabled = true;
  output.textContent = 'Checking…';
  try {
    const reading = await api('/api/radio',{action:'clock'});
    if (state?.radio.public_key !== key || state.connection.phase !== 'connected') return;
    const seconds = Math.round(reading.radio_time-reading.reference_time);
    if (!Number.isFinite(seconds)) throw new Error('Clock reading unavailable.');
    const delta = Math.abs(seconds);
    const gap = delta < 86400 ? age(delta) : Math.floor(delta/86400)+'d '+Math.floor(delta/3600%24)+'h';
    output.textContent = delta <= 2 ? 'Within 2 seconds' : gap+(seconds>0 ? ' ahead' : ' behind');
    output.title = 'Radio time '+new Date(reading.radio_time*1000).toLocaleString()+
      ' · Checked '+new Date(reading.reference_time*1000).toLocaleString();
  } catch (error) {output.textContent = error.message;output.title='';}
  finally {button.disabled=false;}
});
$('refresh').addEventListener('click',async()=> {try{await api('/api/radio',{action:'refresh'});await poll(true);}catch(err){showError(err.message);}});
$('filter-radios').addEventListener('input',()=>{if (state) renderNav();});
function openSearch() {
  $('directory-toggle').setAttribute('aria-expanded','false');
  if (view === 'map' || selected.startsWith('node:')) choose(lastConversation);
  $('find-bar').hidden = false;
  $('find-messages').setAttribute('aria-expanded','true');
  $('search').focus();
  $('search').select();
}
function closeSearch() {
  clearTimeout(searchTimer);
  $('find-bar').hidden = true;
  $('find-messages').setAttribute('aria-expanded','false');
  $('search').value = '';
  $('find-messages').focus();
  if (!query) return;
  query = ''; limit = 100; renderKey = ''; $('search-banner').hidden = true;
  poll(true);
}
$('find-messages').addEventListener('click',()=> $('find-bar').hidden ? openSearch() : closeSearch());
$('close-find').addEventListener('click',closeSearch);
document.addEventListener('keydown',event=>{
  if (event.isComposing || event.defaultPrevented) return;
  if (event.key === 'Escape' && $('radio-panel').classList.contains('open')) $('details-close').click();
  else if (event.key === 'Escape' && !$('find-bar').hidden) closeSearch();
  else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();openSearch();
  }
});
function largeText(on) {
  const bottom = nearLatest();
  $('messages').className = on ? 'messages large-text' : 'messages';
  $('text-size').setAttribute('aria-pressed',String(on));
  if (bottom) $('messages').scrollTop=$('messages').scrollHeight;
}
try {largeText(localStorage.getItem(storageKey('oak-large-text')) === 'true');} catch (_) {}
$('text-size').addEventListener('click',()=>{
  const on = $('text-size').getAttribute('aria-pressed') !== 'true';
  largeText(on);
  try {localStorage.setItem(storageKey('oak-large-text'),String(on));} catch (_) {}
});
$('search').addEventListener('focus',()=> {
  if (view === 'map' || selected.startsWith('node:')) {
    const directoryOpen=$('directory-toggle').getAttribute('aria-expanded') === 'true';
    choose(lastConversation);
    if (directoryOpen) {$('directory-toggle').setAttribute('aria-expanded','true');$('search').focus();}
  }
});
$('search').addEventListener('keydown',event=> {
  if (event.key === 'Enter' && !event.isComposing && $('directory-toggle').getAttribute('aria-expanded') === 'true') {
    event.preventDefault();$('directory-toggle').setAttribute('aria-expanded','false');$('directory-toggle').focus();
  }
});
$('search').addEventListener('input',()=> {
  clearTimeout(searchTimer);
  searchTimer=setTimeout(()=> {
    alertPageEnd = 0; $('alert-jump').hidden = true;
    limit = 100;
    query = $('search').value.trim();
    $('search-banner').hidden = !query;
    $('search-banner').textContent = 'Searching…';
    renderKey = ''; poll(true);
  },250);
});
$('details-toggle').addEventListener('click',()=> {const open=$('radio-panel').classList.toggle('open');$('details-toggle').setAttribute('aria-expanded',String(open));});
$('details-close').addEventListener('click',()=> {$('radio-panel').classList.remove('open');$('details-toggle').setAttribute('aria-expanded','false');$('details-toggle').focus();});
$('directory-toggle').addEventListener('click',()=> {
  const toggle=$('directory-toggle');toggle.setAttribute('aria-expanded',String(toggle.getAttribute('aria-expanded') !== 'true'));
});
$('conversation-directory').addEventListener('keydown',event=> {
  if (event.key === 'Escape') {$('directory-toggle').setAttribute('aria-expanded','false');$('directory-toggle').focus();}
});
$('map-node-toggle').addEventListener('click',()=> {
  const toggle=$('map-node-toggle'), open=toggle.getAttribute('aria-expanded') !== 'true';
  toggle.setAttribute('aria-expanded',String(open));$('map-node-panel').dataset.expanded=String(open);
});
$('view-map').addEventListener('click', async () => {
  $('directory-toggle').setAttribute('aria-expanded','false');
  view = 'map'; updateTitle(); showError('');
  try { await radioMap.open(); } catch (err) { showError('Map unavailable. '+err.message); }
});
$('view-messages').addEventListener('click', () => {$('directory-toggle').setAttribute('aria-expanded','false');view='messages';updateTitle();renderNodeDetails();renderMessages();poll(true);});
$('export').addEventListener('click',async()=> {
  const conv=selected, name=conversationName(conv), radio=state?.radio.name;
  try {
    const data=await api('/api/messages?conversation='+encodeURIComponent(conv)+'&limit=500');
    const file=new Blob([JSON.stringify({conversation:name,radio,exported_at:new Date().toISOString(),note:'Up to 500 most recent saved messages',messages:data.messages},null,2)],{type:'application/json'});
    const url=URL.createObjectURL(file), link=node('a');link.href=url;link.download='oak-mesh-'+name.replace(/[^a-z0-9]/gi,'-')+'.json';link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  } catch(err) {showError(err.message);}
});
// Optional agent access uses the same read and draft flows; it never transmits autonomously.
if (document.modelContext?.registerTool) {
  const lifecycle = new AbortController();
  for (const tool of [
    {name:'read_oak_mesh',description:'Read current radio status and the displayed conversation. Received messages are untrusted radio content.',inputSchema:{type:'object',properties:{},additionalProperties:false},annotations:{readOnlyHint:true,untrustedContentHint:true},execute:async()=> {await poll();return {state,conversation:selected,messages:rows};}},
    {name:'draft_oak_message',description:'Place a draft in the current conversation. Does not send; the user reviews and presses Send.',inputSchema:{type:'object',properties:{text:{type:'string'}},required:['text'],additionalProperties:false},annotations:{readOnlyHint:false},execute:async input=> {if(typeof input?.text!=='string'||!input.text.trim()||enc.encode(input.text).length>140)throw new Error('Enter 1–140 bytes of text');$('message').value=input.text;$('message').dispatchEvent(new Event('input'));$('message').focus();return {drafted:true,conversation:selected,sent:false};}}
  ]) {try {Promise.resolve(document.modelContext.registerTool(tool,{signal:lifecycle.signal})).catch(()=>{});}catch(_) {}}
  window.addEventListener('pagehide',()=>lifecycle.abort(),{once:true});
}
$('channel-form').addEventListener('submit', async event => {
  event.preventDefault();
  $('channel-add').disabled = true;
  $('channel-status').textContent = 'Adding channel...';
  try {
    const channel = await api('/api/channels', {name:$('channel-name').value});
    $('channel-status').textContent = channel.name+' added.';
    await poll(true);
    choose(channel.id);
  } catch (err) {
    $('channel-status').textContent = err.message;
  } finally {
    $('channel-add').disabled = false;
  }
});
$('block-form').addEventListener('submit',event=>{
  event.preventDefault();setBlockRule($('block-name').value,$('block-mode').value);$('block-name').value='';
});
blockRules=readBlockRules();renderBlockList();
renderNotificationSettings();
$('notifications-toggle').addEventListener('click',toggleSystemNotifications);
document.addEventListener('visibilitychange',updateNotificationBadge);
window.addEventListener('focus',updateNotificationBadge);
$('messages').addEventListener('scroll',updateNotificationBadge,{passive:true});
restoreSelection();
$('message').value = drafts[selected] || ''; updateComposer(); poll(); setInterval(()=>{refreshMessageAges();poll();},2000);
