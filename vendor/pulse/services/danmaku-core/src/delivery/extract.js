// Executed by the private extractor process. The only native callback decodes
// protobufs from the provider's in-memory descriptor pool.
(async () => {
  // JSONata uses Node Buffer's binary (Latin-1) form for these two builtins.
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  globalThis.window = {
    btoa(input) {
      let output = '';
      for (let i = 0; i < input.length; i += 3) {
        const first = input.charCodeAt(i) & 255;
        const second = input.charCodeAt(i + 1) & 255;
        const third = input.charCodeAt(i + 2) & 255;
        output += alphabet[first >> 2] + alphabet[(first & 3) << 4 | second >> 4]
          + (i + 1 < input.length ? alphabet[(second & 15) << 2 | third >> 6] : '=')
          + (i + 2 < input.length ? alphabet[third & 63] : '=');
      }
      return output;
    },
    atob(input) {
      let output = '', chunk = 0, bits = 0;
      for (const char of input) {
        if (char === '=') break;
        const index = char === '-' ? 62 : char === '_' ? 63 : alphabet.indexOf(char);
        if (index < 0) continue;
        chunk = chunk << 6 | index;
        bits += 6;
        if (bits >= 8) {
          bits -= 8;
          output += String.fromCharCode(chunk >>> bits & 255);
        }
      }
      return output;
    },
  };
  const { rules, rows } = JSON.parse(input);
  const compiled = rules.rules.map(rule => {
    const expression = jsonata(rules.prelude?.trim() ? `( ${rules.prelude}; ${rule.expr} )` : rule.expr);
    expression.registerFunction('pb', (name, encoded) => {
      const value = decodeProto(name, encoded);
      return value == null ? undefined : JSON.parse(value);
    }, '<ss:o>');
    return {
      pattern: new RegExp(rule.pattern),
      discard: (rule.discardPatterns || []).map(pattern => new RegExp(pattern)),
      expression,
    };
  });
  const events = [];
  for (const [source, row] of rows.entries()) {
    const cmd = String(row.command?.cmd || '');
    const rule = compiled.find(item => item.pattern.test(cmd) && !item.discard.some(pattern => pattern.test(cmd)));
    if (!rule) continue;
    const result = await rule.expression.evaluate(row.command);
    for (const item of Array.isArray(result) ? result : [result]) {
      if (!item || typeof item !== 'object') continue;
      const kind = ['danmaku', 'runtimeDelta', 'lifecycleSignal'].find(
        field => item[field] && typeof item[field] === 'object' && !Array.isArray(item[field]),
      );
      if (!kind) continue;
      const fields = item[kind];
      if (Object.keys(fields).length > 256 || Object.values(fields).some(value =>
        !['string', 'number', 'boolean'].includes(typeof value) || typeof value === 'number' && !Number.isFinite(value)
      )) throw Error('fields');
      events.push({ source, event: { roomId: row.roomId, streamerUid: row.streamerUid, eventTsMs: row.eventTsMs,
        rulesVersion: rules.version, [kind]: fields } });
      if (events.length > 1000) throw Error('limit');
    }
  }
  return JSON.stringify(events);
})()
