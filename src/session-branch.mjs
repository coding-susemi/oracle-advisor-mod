const thenable = val => val != null && typeof val.then === 'function';

export function mapMaybe(val, fn) {
  return thenable(val) ? val.then(fn) : fn(val);
}

function unavailable(cause) {
  throw Object.assign(new Error('Session history unavailable', { cause }), { code: 'branch_unavailable' });
}

function readArray(read, fromId) {
  const select = entries => {
    if (!Array.isArray(entries)) return unavailable();
    if (fromId === undefined) return entries;
    // Some hosts ignore fromId. Never substitute the current leaf for a missing anchor.
    const index = entries.findIndex(entry => entry?.id === fromId);
    if (index < 0) return unavailable();
    return index === entries.length - 1 ? entries : entries.slice(0, index + 1);
  };
  let value;
  try {
    value = read();
    if (thenable(value)) return Promise.resolve(value).then(select, unavailable);
  } catch (error) {
    return unavailable(error);
  }
  return select(value);
}

export function readBranch(sm, { full = true, fromId } = {}) {
  return readArray(() => {
    const preferFull = full || typeof sm?.getBranch !== 'function';
    const method = preferFull && typeof sm?.getFullBranch === 'function' ? sm.getFullBranch : sm?.getBranch;
    if (typeof method !== 'function') return undefined;
    return fromId === undefined ? method.call(sm) : method.call(sm, fromId);
  }, fromId);
}

export function readEntries(sm) {
  return readArray(() => sm.getEntries());
}

export function leafIdOf(sm) {
  try {
    const direct = typeof sm?.getLeafId === 'function';
    const value = direct ? sm.getLeafId() : readBranch(sm, { full: false });
    if (thenable(value)) {
      // A synchronous caller cannot use the result, but still owns any rejection.
      void Promise.resolve(value).catch(() => null);
      return null;
    }
    return direct ? value : value.at(-1)?.id ?? null;
  } catch {
    return null;
  }
}
