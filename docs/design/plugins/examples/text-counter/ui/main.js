const input = document.getElementById('input');
const count = document.getElementById('count');
const han = document.getElementById('han');
const words = document.getElementById('words');
const lines = document.getElementById('lines');

function update() {
  const text = input.value.replace(/\r\n?/g, '\n');
  count.textContent = String(Array.from(text).length);
  han.textContent = String((text.match(/\p{Unified_Ideograph}/gu) || []).length);
  words.textContent = String((text.match(/[A-Za-z]+/g) || []).length);
  lines.textContent = String(text ? text.split('\n').length : 0);
}

input.addEventListener('input', update);
document.getElementById('clear').addEventListener('click', () => {
  input.value = '';
  update();
});
update();
