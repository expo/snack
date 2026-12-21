function read(counter?: { count: number; next?(): number }): number | undefined {
  return counter?.next?.();
}

function initialize(counter: { count?: number }): number {
  return (counter.count ??= 0);
}

function label(counter: { count: number } | undefined, enabled: boolean): string {
  return counter?.count && enabled ? 'set' : 'empty';
}

function drain(values: number[]): void {
  while (values.length) {
    values.pop();
  }
}

module.exports = { read, initialize, label, drain };
