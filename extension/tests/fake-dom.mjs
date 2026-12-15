// A stand-in for the few DOM features the extension pages use: children (nodes or strings), text computed from
// them as in a real DOM, class names, data attributes and custom properties.
export function fakeElement(tag = 'div') {
  return {
    tagName: tag.toUpperCase(), children: [], dataset: {}, className: '',
    addEventListener() {}, querySelectorAll: () => [],
    style: {setProperty(name, value) { this[name] = value; }},
    attributes: {}, setAttribute(name, value) { this.attributes[name] = String(value); },
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    get textContent() { return this.children.map(child => typeof child === 'string' ? child : child.textContent ?? '').join(''); },
    set textContent(value) { this.children = value === '' || value == null ? [] : [String(value)]; },
  };
}

export function fakeDocument(extra = {}) {
  const elements = new Map();
  const el = id => elements.get(id) ?? elements.set(id, fakeElement()).get(id);
  return {el, document: {getElementById: el, querySelectorAll: () => [], createElement: fakeElement, ...extra}};
}
