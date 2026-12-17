import React from 'react';
import { lengthText, toCut, lineMax } from '../units';

/**
 * How much cloth (13 Nov 2026, PLAN-fabrics.md). The quick lengths the shop chose (1 m, 2.5 m for a blouse, 5.5 m for a
 * saree) are one tap, rounded up to the cut. "Other" opens a box to type any length (owner, 17 Dec 2026: 3.5 m took five
 * taps on − and +). A typed length is rounded UP to the smallest cut, never above what is in stock (when the shop shows
 * it) or 100 m, and the box says when it was changed. Centimetres in, centimetres out.
 */
const metresText = (cm) => String(Number(cm) / 100);

export default function LengthPicker({ cut, value, onChange, quick = [], available = null }) {
  const most = Math.min(lineMax('METRE'), available ?? Infinity);
  const top = Math.floor(most / cut) * cut || cut;
  const fit = (cm) => Math.max(cut, Math.min(toCut(cm, cut), top));
  const choices = [...new Set(quick.map(q => toCut(q, cut)))].filter(q => q <= most);
  const [other, setOther] = React.useState(() => !choices.includes(value));
  const [text, setText] = React.useState(() => metresText(value));
  const [said, setSaid] = React.useState(null);
  const box = React.useRef(null);
  const typing = other || !choices.length;

  const typed = (t) => {
    const clean = t.replace(',', '.');
    if (!/^\d{0,3}(\.\d{0,2})?$/.test(clean)) return; // digits and up to two decimals only
    setText(clean);
    const n = Number(clean);
    if (!clean || !Number.isFinite(n) || n <= 0) { setSaid(null); return; }
    const cm = Math.round(n * 100), got = fit(cm);
    onChange(got);
    setSaid(got === cm ? null : cm > top ? `The most is ${lengthText(top)}.` : `Cut in steps of ${lengthText(cut)}: you get ${lengthText(got)}.`);
  };
  const pickOther = () => { setOther(true); setText(metresText(value)); setSaid(null); setTimeout(() => box.current?.select(), 0); };
  const pick = (q) => { setOther(false); setSaid(null); onChange(q); setText(metresText(q)); };

  return (
    <div className="lengthpick" role="group" aria-label="Length">
      {choices.length ? (
        <div className="lp-quick">
          {choices.map(q => (
            <button key={q} type="button" className={`lp-chip${!other && q === value ? ' on' : ''}`} aria-pressed={!other && q === value} onClick={() => pick(q)}>{lengthText(q)}</button>
          ))}
          <button type="button" className={`lp-chip${other ? ' on' : ''}`} aria-pressed={other} onClick={pickOther}>Other</button>
        </div>
      ) : null}
      {typing ? (
        <label className="lp-typed">
          <input ref={box} className="lp-input" inputMode="decimal" autoComplete="off" aria-label="Length in metres"
            value={text} onChange={e => typed(e.target.value)} onBlur={() => { setText(metresText(value)); }} />
          <span>metres</span>
        </label>
      ) : null}
      <p className="lp-note" aria-live="polite">{said ?? `Any length in steps of ${lengthText(cut)}, from ${lengthText(cut)}.`}</p>
    </div>
  );
}
