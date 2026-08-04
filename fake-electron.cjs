try {
  Object.defineProperty(process.versions, 'electron', { value: '30.0.9', configurable: true, enumerable: true });
} catch (e) { process.versions.electron = '30.0.9'; }
