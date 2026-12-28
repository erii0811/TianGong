// Preserve the leaf and its assertion, not the wrapper's "test failed" message.
export default async function* report(events) {
  for await (const { type, data } of events) {
    if (!['test:pass', 'test:fail'].includes(type) || data.skip || data.todo || data.details.type === 'suite') continue;
    const error = data.details.error?.cause ?? data.details.error;
    yield JSON.stringify({ name: data.name, ok: type === 'test:pass', code: error?.code,
      message: String(error?.message ?? error ?? '') }) + '\n';
  }
}
