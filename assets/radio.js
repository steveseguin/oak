'use strict';
const draft = document.getElementById('draft');
const budget = document.getElementById('budget');
const remaining = document.getElementById('remaining');
const used = document.getElementById('used');
const copy = document.getElementById('copy-draft');
const encoder = new TextEncoder();

const transports = [];
if (navigator.bluetooth) transports.push('Bluetooth');
if (navigator.serial) transports.push('USB Serial');
document.getElementById('support').textContent = transports.length
  ? 'This browser supports '+transports.join(' and ')+'. Disconnect any other app using the radio first.'
  : 'This browser has no direct radio connection. Use Oak Mesh with a server or open this page in a compatible browser.';

function measure() {
  const size = encoder.encode(draft.value).length;
  const limit = Number(budget.value);
  used.max = limit;
  used.value = Math.min(size,limit);
  used.classList.toggle('over',size>limit);
  remaining.textContent = size+' / '+limit+' bytes · '+Math.abs(limit-size)+(size>limit?' over':' left');
  copy.disabled = !draft.value.trim() || size>limit;
  copy.textContent = 'Copy message';
}
draft.addEventListener('input',measure);
budget.addEventListener('change',measure);
copy.addEventListener('click',async()=>{
  const text=draft.value;
  try {
    await navigator.clipboard.writeText(text);
    if (text===draft.value) copy.textContent='Copied';
  } catch (_) {
    draft.select();
    copy.textContent='Copy manually';
  }
});
measure();
