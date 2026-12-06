export class LinkedList {
  head = null;
  tail = null;

  append(value) {
    const node = {value, next: null};
    if (this.tail) this.tail.next = node;
    else this.head = node;
    this.tail = node;
  }

  shift() {
    if (!this.head) return undefined;
    const {value, next} = this.head;
    this.head = next;
    if (!next) this.tail = null;
    return value;
  }

  *[Symbol.iterator]() {
    for (let node = this.head; node; node = node.next) yield node.value;
  }
}

export class PriorityQueue {
  items = [];

  constructor(before) {
    this.before = before;
  }

  push(value) {
    const items = this.items;
    let index = items.push(value) - 1;
    while (index > 0) {
      const parent = Math.floor((index - 1) / 2);
      if (!this.before(items[index], items[parent])) break;
      [items[index], items[parent]] = [items[parent], items[index]];
      index = parent;
    }
  }

  pop() {
    const items = this.items;
    const first = items[0];
    const last = items.pop();
    if (!items.length) return first;
    items[0] = last;
    let index = 0;
    while (2 * index + 1 < items.length) {
      const left = 2 * index + 1;
      const right = left + 1;
      const child = right < items.length && this.before(items[right], items[left]) ? right : left;
      if (!this.before(items[child], items[index])) break;
      [items[index], items[child]] = [items[child], items[index]];
      index = child;
    }
    return first;
  }
}

export function queueSnapshot(tokens) {
  const normal = new LinkedList();
  const priority = new PriorityQueue((a, b) =>
    a.priority > b.priority || (a.priority === b.priority && a.position < b.position)
  );
  for (const token of tokens) {
    if (token.priority) priority.push(token);
    else normal.append(token);
  }
  const heap = priority.items.slice();
  const order = [];
  while (priority.items.length) order.push(priority.pop());
  while (normal.head) order.push(normal.shift());
  return {order, heap, fifo: tokens.filter(token => !token.priority)};
}

export function specialtyTree(doctors) {
  const groups = new Map();
  for (const doctor of doctors) {
    if (!groups.has(doctor.specialty)) groups.set(doctor.specialty, []);
    groups.get(doctor.specialty).push(doctor);
  }
  return {name: 'Hospital', children: [...groups].map(([name, children]) => ({name, children}))};
}

export function mergeSort(items, compare) {
  if (items.length < 2) return items.slice();
  const middle = Math.floor(items.length / 2);
  const left = mergeSort(items.slice(0, middle), compare);
  const right = mergeSort(items.slice(middle), compare);
  const result = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) {
    result.push(compare(left[i], right[j]) <= 0 ? left[i++] : right[j++]);
  }
  return result.concat(left.slice(i), right.slice(j));
}
