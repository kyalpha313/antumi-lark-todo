export function element<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  node.textContent = text
  return node
}
export function button(text: string, act: () => void, className = ''): HTMLButtonElement {
  const node = element('button', className, text)
  node.type = 'button'
  node.addEventListener('click', act)
  return node
}
const shapes = {
  待领取: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  进行中: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M12 6v6l4 3',
  等你回复: 'M3 4h18v13H9l-5 4V4 M7 9h10 M7 12h6',
  待验收: 'M8 5H5v16h14V5h-3 M9 3h6v4H9Z M8 13l3 3 5-6',
  已完成: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M7 12l3 3 7-7',
  已忽略: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0 M7 12h10',
  warning: 'M12 3 2 20h20Z M12 9v4 M12 16v.3',
  date: 'M4 5h16v16H4Z M4 10h16 M8 3v4 M16 3v4',
  external: 'M11 4H4v16h16v-7 M14 3h7v7 M21 3 11 13',
  previous: 'M15 5l-7 7 7 7', next: 'M9 5l7 7-7 7', down: 'M5 9l7 7 7-7',
  close: 'M5 5l14 14 M5 19 19 5',
  refresh: 'M21 5v6h-6 M3 19v-6h6 M21 11A9 9 0 0 0 4 8 M3 13a9 9 0 0 0 17 3',
  settings: 'M9 3h6l1 3 3 1 2 4-2 2 1 3-3 3-3-1-2 3-4-1-1-3-3-1-1-4 2-2-1-3 3-2 2 1Z M15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0'
}
export function icon(key: string) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', shapes[key as keyof typeof shapes] ?? shapes.warning)
  svg.append(path)
  return svg
}
export function iconButton(label: string, name: keyof typeof shapes, act: () => void) {
  const control = button('', act, 'icon')
  control.title = label
  control.setAttribute('aria-label', label)
  control.append(icon(name), element('span', 'visually-hidden', label))
  return control
}
