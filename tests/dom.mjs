/*
 * Крошечный DOM с надстройками Obsidian (createDiv/createSpan/addClass/…). Настоящего
 * браузера тут нет, поэтому проверяем не вид, а состав: какие строки нарисовались, что
 * к ним привязано и что происходит по клику.
 */
class El {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.parent = null;
    this.classes = new Set();
    this.attrs = {};
    this.dataset = {};
    this.style = {};
    this.listeners = new Map();
    this.textNodes = [];
    this.value = "";
    this.disabled = false;
    this.type = "";
    this.open = false;
    this.win = globalThis;
  }
  /* --- дерево --- */
  append(child) {
    child.parent = this;
    this.children.push(child);
    return child;
  }
  createEl(tag, opts = {}) {
    const el = new El(tag);
    if (opts.cls) for (const c of String(opts.cls).split(/\s+/).filter(Boolean)) el.classes.add(c);
    if (opts.text) el.textNodes.push(String(opts.text));
    if (opts.attr) for (const [k, v] of Object.entries(opts.attr)) el.setAttr(k, v);
    if (opts.type) el.type = opts.type;
    return this.append(el);
  }
  createDiv(opts) {
    return this.createEl("div", opts);
  }
  createSpan(opts) {
    return this.createEl("span", opts);
  }
  appendText(s) {
    this.textNodes.push(String(s));
  }
  setText(s) {
    this.textNodes = [String(s)];
    this.children = [];
  }
  empty() {
    this.children = [];
    this.textNodes = [];
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  detach() {
    this.remove();
  }
  contains(el) {
    if (el === this) return true;
    return this.children.some((c) => c.contains(el));
  }
  instanceOf() {
    return true;
  }
  /* --- классы и атрибуты --- */
  addClass(...cs) {
    for (const c of cs) this.classes.add(c);
  }
  removeClass(...cs) {
    for (const c of cs) this.classes.delete(c);
  }
  toggleClass(c, on) {
    if (on) this.classes.add(c);
    else this.classes.delete(c);
  }
  hasClass(c) {
    return this.classes.has(c);
  }
  setAttr(k, v) {
    this.attrs[k] = String(v);
    if (k === "draggable") this.draggable = v === "true" || v === true;
  }
  getAttribute(k) {
    return this.attrs[k] != null ? this.attrs[k] : null;
  }
  get classList() {
    return {
      contains: (c) => this.classes.has(c),
      toggle: (c, on) => this.toggleClass(c, on),
      add: (c) => this.classes.add(c),
      remove: (c) => this.classes.delete(c),
    };
  }
  get parentElement() {
    return this.parent;
  }
  get childElementCount() {
    return this.children.length;
  }
  get scrollWidth() {
    return 100;
  }
  get clientWidth() {
    return 100;
  }
  get inputEl() {
    return this;
  }
  isShown() {
    return true;
  }
  getBoundingClientRect() {
    return { left: 0, right: 0, top: 0, bottom: 0, width: 100, height: 20 };
  }
  focus() {}
  select() {}
  blur() {}
  /* --- события --- */
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  removeEventListener() {}
  fire(type, ev = {}) {
    for (const fn of this.listeners.get(type) || []) fn({ preventDefault() {}, stopPropagation() {}, ...ev });
  }
  /* --- поиск --- */
  get text() {
    return this.textNodes.join("") + this.children.map((c) => c.text).join(" ");
  }
  all(pred, out = []) {
    if (pred(this)) out.push(this);
    for (const c of this.children) c.all(pred, out);
    return out;
  }
  byClass(cls) {
    return this.all((e) => e.classes.has(cls));
  }
  querySelector(sel) {
    const cls = sel.replace(/^\./, "");
    return this.byClass(cls)[0] || null;
  }
  querySelectorAll(sel) {
    const cls = sel.replace(/^\./, "");
    return this.byClass(cls);
  }
}

/** Компоненты настроек Obsidian в объёме, который использует плагин. */
class ValueComponent {
  constructor(el) {
    this.el = el;
    this.inputEl = el;
    this.value = "";
    this.changed = null;
  }
  setValue(v) {
    this.value = v;
    this.el.value = v;
    return this;
  }
  getValue() {
    return this.value;
  }
  setPlaceholder(p) {
    this.placeholder = p;
    return this;
  }
  setDisabled(v) {
    this.disabled = v;
    return this;
  }
  setTooltip(v) {
    this.tooltip = v;
    return this;
  }
  setIcon(v) {
    this.icon = v;
    return this;
  }
  setButtonText(v) {
    this.text = v;
    return this;
  }
  setCta() {
    return this;
  }
  addOptions(o) {
    this.options = o;
    return this;
  }
  onChange(fn) {
    this.changed = fn;
    return this;
  }
  onClick(fn) {
    this.clicked = fn;
    return this;
  }
  /** Как будто пользователь поменял значение поля. */
  change(v) {
    this.setValue(v);
    if (this.changed) this.changed(v);
    this.el.fire("change");
  }
}

class Setting {
  constructor(containerEl) {
    this.settingEl = containerEl.createDiv({ cls: "setting-item" });
    this.controlEl = this.settingEl.createDiv({ cls: "setting-item-control" });
    this.components = [];
    this.name = "";
    this.desc = "";
    this.heading = false;
  }
  setName(v) {
    this.name = v;
    this.settingEl.setAttr("data-name", v);
    return this;
  }
  setDesc(v) {
    this.desc = typeof v === "string" ? v : "";
    return this;
  }
  setHeading() {
    this.heading = true;
    this.settingEl.addClass("setting-item-heading");
    return this;
  }
  addToggle(cb) {
    return this.add("toggle", cb);
  }
  addText(cb) {
    return this.add("text", cb);
  }
  addDropdown(cb) {
    return this.add("dropdown", cb);
  }
  addButton(cb) {
    return this.add("button", cb);
  }
  addExtraButton(cb) {
    return this.add("extra", cb);
  }
  add(kind, cb) {
    const c = new ValueComponent(this.controlEl.createEl(kind === "text" ? "input" : "button"));
    c.kind = kind;
    this.components.push(c);
    cb(c);
    return this;
  }
}

export { El, Setting, ValueComponent };
