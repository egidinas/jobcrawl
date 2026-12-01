import test from 'node:test';
import assert from 'node:assert/strict';
const { cleanCo, coTitle } = await import('../assets/app.js');
test('source suffixes are cut, real brackets stay', () => {
  for (const [raw, want] of [['Jobgether (lever)', 'Jobgether'], ['Airbus (Workday, all sites)', 'Airbus'], ['Synopsys (Avature, all sites incl. Ansys)', 'Synopsys'],
    ['EOS (greenhouse)', 'EOS'], ['OHB-System AG (via Space Individuals)', 'OHB-System AG'], ['fabplus GmbH (via EURES)', 'fabplus GmbH'], ['Micron (External)', 'Micron'],
    ['Micron [External]', 'Micron'], ['Foo (Bar) GmbH', 'Foo (Bar) GmbH'], ['Plain AG', 'Plain AG'], ['', '']]) assert.equal(cleanCo(raw), want, raw);
});
test('the raw name is kept as hover title', () => { cleanCo('Micron (External)'); assert.match(coTitle('Micron'), /title="Micron \(External\)"/); assert.equal(coTitle('Plain AG'), ''); });
