// Evict the least recently used value when the set grows past capacity
export default class RecentSet<T> {
  private readonly values = new Set<T>();

  constructor(private readonly capacity: number) {}

  // Move hits to the end so insertion order tracks recency
  has(value: T): boolean {
    if (!this.values.delete(value)) {
      return false;
    }
    this.values.add(value);
    return true;
  }

  add(value: T): void {
    this.values.delete(value);
    this.values.add(value);
    if (this.values.size > this.capacity) {
      this.values.delete(this.values.values().next().value as T);
    }
  }

  clear(): void {
    this.values.clear();
  }
}
