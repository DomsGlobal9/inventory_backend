import React, { useEffect, useRef, useState } from 'react';
import { tryOn, sendCode, checkCode, heldProof, holdProof, dropProof } from '../api';
import { Working, Dressing } from '../components/Motion';
import Camera, { cameraWorksHere } from './Camera';
import { shrinkFile, MAX_BYTES } from '../tryphoto';

/*
 * A try-on that is still being made, kept beside the sheet rather than inside it (13 Nov). Each try-on costs
 * the shop a generation, so closing the sheet and opening it again -- or tapping twice -- must never start a
 * second one: the reopened sheet picks up the same one, still working or already done. Kept ten minutes.
 */
const running = new Map();
const KEEP_MS = 10 * 60 * 1000;
const keyOf = (slug, productCode, variantCode) => `${slug}|${productCode}|${variantCode ?? ''}`;
function startTryOn(key, photo, ask) {
  const entry = { photo, at: Date.now(), done: false, result: null, error: null };
  entry.promise = ask().then(
    out => { entry.result = out?.imageUrl ?? null; entry.done = true; return entry; },
    err => { entry.error = err; entry.done = true; return entry; }
  );
  running.set(key, entry);
  return entry;
}
function heldTryOn(key) {
  const e = running.get(key);
  if (e && Date.now() - e.at > KEEP_MS) { running.delete(key); return null; }
  return e ?? null;
}

/**
 * "See it on you."
 *
 * A shopper picks a photograph of themselves and sees the piece on it. Their photograph goes to the
 * shop's server, is used once, and is deleted -- said plainly on the sheet, because asking somebody
 * for a picture of themselves without saying what happens to it is not a reasonable thing to do.
 *
 * THIS IS THE MOMENT THE SHOP IS SELLING. A customer who sees a ₹45,000 saree on themselves has
 * decided something, and the screen they decide it on should not look like a file dialog. So the
 * result gets the whole sheet, on a dark backdrop that takes the shop away, with a hold-to-compare
 * that puts their own photograph back for as long as they press -- which is the thing everybody
 * does anyway, and the thing that makes the difference obvious.
 *
 * Nothing is uploaded until they press the button: choosing a photograph shows it here, on their
 * own phone, and they can change their mind. Every try-on costs the shop a generation from its own
 * allowance, so this is deliberately one photograph at a time rather than a live camera.
 */

/*
 * Whether this device has a camera worth offering.
 *
 * `pointer: coarse` is a better question than sniffing the user agent: it asks whether the thing
 * being used is a finger, which on every phone and tablet also means there is a camera in it. A
 * laptop gets the plain file picker, because "take a photo" on a desktop opens a webcam pointed at
 * somebody's face from forty centimetres away, which is no use for a saree.
 */
const hasCamera = () => {
  try { return window.matchMedia?.('(pointer: coarse)')?.matches === true; }
  catch { return false; }
};

/*
 * Their WhatsApp number first (owner, 28 Oct), proved with a code from the shop's own number, so the
 * shop knows who tried what. Only when the shop can send a code (`asksForNumber`, the shop's
 * canVerifyPhone): a shop with no WhatsApp linked lets everybody try on as before. Once proved, this
 * phone keeps the pass for 30 days and goes straight to the photograph.
 */
function NumberStep({ slug, onProved }) {
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState(null);

  const send = async () => {
    if (phone.replace(/\D/g, '').length < 10) { setSaid('Enter your 10-digit WhatsApp number.'); return; }
    setBusy(true); setSaid(null);
    try {
      await sendCode(slug, phone, undefined, 'TRYON');
      setSent(true); setCode('');
      setSaid('OTP sent to your WhatsApp.');
    } catch (err) {
      setSaid(err?.message ?? 'We could not send the OTP. Please try again.');
    } finally { setBusy(false); }
  };

  const check = async () => {
    setBusy(true); setSaid(null);
    try {
      const out = await checkCode(slug, phone, code);
      holdProof(slug, out?.token);
      onProved();
    } catch (err) {
      setSaid(err?.message ?? 'That OTP is not correct.');
    } finally { setBusy(false); }
  };

  return (
    <div className="verify tryverify">
      {sent ? (
        <>
          <label>
            <span>OTP sent to your WhatsApp</span>
            <input value={code} onChange={e => setCode(e.target.value)} inputMode="numeric"
              autoComplete="one-time-code" maxLength={6} placeholder="123456" aria-label="The 6-digit code sent to your WhatsApp" autoFocus />
          </label>
          <div className="row">
            <button type="button" className="go" disabled={busy || code.replace(/\D/g, '').length !== 6} onClick={check}>
              {busy ? 'Checking…' : 'Confirm'}
            </button>
            <button type="button" className="again" disabled={busy} onClick={send}>Resend OTP</button>
            <button type="button" className="again" disabled={busy} onClick={() => { setSent(false); setSaid(null); }}>Change number</button>
          </div>
        </>
      ) : (
        <>
          <p className="why">Enter your mobile number to receive an OTP on WhatsApp.</p>
          <label>
            <span>WhatsApp number</span>
            <input value={phone} onChange={e => setPhone(e.target.value)} inputMode="tel" autoComplete="tel"
              placeholder="98480 11122" maxLength={16} />
          </label>
          <button type="button" className="go" disabled={busy} onClick={send}>{busy ? 'Sending OTP…' : 'Get OTP'}</button>
        </>
      )}
      {said ? <p className="said" role="status">{said}</p> : null}
    </div>
  );
}

export default function TryOn({ slug, product, chosen, asksForNumber = false, onClose }) {
  // Proved already on this phone (the pass from the code), or not asked at all for this shop.
  const [proved, setProved] = useState(() => !asksForNumber || !!heldProof(slug));
  const fileRef = useRef(null);
  const cameraRef = useRef(null);
  const [onPhone] = useState(hasCamera);
  const [photo, setPhoto] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState(null);
  /* Held down: their own photograph, for as long as they press. */
  const [comparing, setComparing] = useState(false);
  /* The camera inside the sheet is open (Camera.jsx). */
  const [shooting, setShooting] = useState(false);
  /* A chosen photograph is being brought down to size. */
  const [reading, setReading] = useState(false);
  const readingNow = useRef(false);
  const key = keyOf(slug, product.productCode, chosen?.variantCode);
  const alive = useRef(true);
  // Set on every mount, not only the first: React may mount, unmount and mount again (dev), and a sheet that
  // thought it was closed would quietly drop the photo and the try-on result.
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  // Show what a try-on came back with (or why it did not), once, and let it go.
  const settle = (entry) => {
    if (!alive.current) return; // closed meanwhile: kept in `running` for the next time it opens
    running.delete(key);
    setBusy(false);
    if (entry.result) { setResult(entry.result); return; }
    const err = entry.error;
    // The pass ran out, or the shop has just started asking: back to the number, photo kept.
    if (err?.kind === 'NEEDS_NUMBER') { dropProof(slug); setProved(false); setSaid(null); return; }
    setSaid(err?.message ?? 'That did not work. Please try another photograph.');
  };

  // Opened again while one was being made (or after it finished): pick that one up, never start another.
  useEffect(() => {
    const held = heldTryOn(key);
    if (!held) return;
    setPhoto(held.photo);
    if (held.done) { settle(held); return; }
    setBusy(true);
    void held.promise.then(settle);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || readingNow.current || busy) return;
    if (file.size > MAX_BYTES) { setSaid('That photograph is too large to use. Choose another one.'); return; }
    if (/heic|heif/i.test(file.type) || /\.(heic|heif)$/i.test(file.name)) {
      setSaid('This is an iPhone HEIC photo. Share it as a JPEG and choose it again.');
      return;
    }
    if (file.type && !/^image\/(jpeg|png|webp)$/i.test(file.type)) { setSaid('Choose a JPEG or PNG photograph.'); return; }
    readingNow.current = true; setReading(true); setSaid(null);
    try { const small = await shrinkFile(file); if (alive.current) { setPhoto(small); setResult(null); } }
    catch (err) { if (alive.current) setSaid(err?.message ?? 'That photograph could not be read.'); }
    finally { readingNow.current = false; if (alive.current) setReading(false); }
  };

  /* "Take a photo": the camera inside the page where it can run, the phone's own camera app where it cannot. */
  const openCamera = () => {
    if (busy || reading) return;
    setSaid(null);
    if (cameraWorksHere()) setShooting(true);
    else cameraRef.current?.click();
  };

  const go = () => {
    // One try-on per photograph: a second tap, or the same piece already being made, does nothing.
    if (!photo || busy || heldTryOn(key)) return;
    setBusy(true); setSaid(null);
    const entry = startTryOn(key, photo, () => tryOn(slug, product.productCode, photo, chosen?.variantCode));
    void entry.promise.then(settle);
  };

  /* Pressed, not toggled: a compare you have to hold is a compare nobody has to undo. */
  // The press is held by the button itself: its words get shorter while held, so a press near the edge used to fall outside.
  const hold = { onPointerDown: (e) => { try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* the plain press still works */ } setComparing(true); }, onPointerUp: () => setComparing(false),
    onPointerLeave: () => setComparing(false), onPointerCancel: () => setComparing(false) };

  return (
    <div className={`sheet${result ? ' showing' : ''}`} role="dialog" aria-modal="true"
      aria-label={`See ${product.title} on you`}>
      <div className="sheetin">
        <div className="sheethead">
          <h2>{result ? product.title : 'Virtual Try-On'}</h2>
          <button type="button" className="icon" onClick={onClose} aria-label="Close">✕</button>
        </div>

        {!proved ? (
          <NumberStep slug={slug} onProved={() => setProved(true)} />
        ) : shooting ? (
          <Camera
            onShot={(shot) => { setShooting(false); setPhoto(shot); setResult(null); setSaid(null); }}
            onCancel={() => setShooting(false)}
            onPhoneCamera={() => { setShooting(false); cameraRef.current?.click(); }}
            onGallery={() => { setShooting(false); fileRef.current?.click(); }} />
        ) : reading ? (
          <p className="tiny readying" role="status">Getting your photo ready <Working /></p>
        ) : result ? (
          <>
            <div className="tryshot big">
              <img src={result} alt={`${product.title}, on you`} />
              {/* Their own photograph, on top, while the compare is held. */}
              <img className="under" src={photo} alt="" data-show={comparing} />
              <button type="button" className="compare" {...hold}
                aria-label="Hold to see your own photograph">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                  <path d="M12 3v18M8 7 4 11l4 4M16 7l4 4-4 4" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
                {comparing ? 'Your photo' : 'Hold to compare'}
              </button>
            </div>
            <p className="tiny">
              AI-generated preview. The actual fit and drape may vary.
            </p>
            <div className="sheetrow">
              <button type="button" className="go quiet" onClick={() => { setResult(null); setPhoto(null); setSaid(null); }}>
                Another photo
              </button>
              <a className="go" href={result} target="_blank" rel="noopener noreferrer">Open it</a>
            </div>
          </>
        ) : photo ? (
          <>
            {/*
              While it is working, the waiting happens ON the photograph rather than under it.

              It used to be three dots on a line of text below, and the picture sat there looking
              finished -- so on a slow connection people tapped again, or left. Their own
              photograph goes back behind a veil and the shop draws what it is doing on top of it:
              a saree being put on somebody. No bar and no percentage, because the generator
              reports no progress and a bar that invents one is a lie the customer finds out about
              at the end.
            */}
            <div className="tryshot">
              <img src={photo} alt="The photograph you chose" />
              {busy ? <span className="draping"><Dressing /></span> : null}
            </div>
            {said ? <p className="refused">{said}</p> : null}
            <div className="sheetrow">
              <button type="button" className="go quiet" disabled={busy}
                onClick={() => (onPhone ? openCamera() : fileRef.current?.click())}>
                {onPhone ? 'Retake' : 'Choose another'}
              </button>
              <button type="button" className="go" disabled={busy} aria-busy={busy || undefined} onClick={go}>
                {busy ? 'Working…' : 'Try it on'}
              </button>
            </div>
            {/* role=status so the wait is announced to a screen reader, which cannot see the band
                of light. The dots are aria-hidden, so only the words are read out. */}
            {busy ? <p className="tiny" role="status">Creating your look <Working /></p> : null}
          </>
        ) : (
          <>
            {/* What to aim for, drawn rather than described -- three words each, and a figure. */}
            <div className="howto">
              <div>
                <svg viewBox="0 0 40 56" fill="none" aria-hidden="true">
                  <rect x="1" y="1" width="38" height="54" rx="5" stroke="currentColor" strokeWidth="1.6" opacity=".35" />
                  <circle cx="20" cy="17" r="6" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M20 24v20M13 30l7-6 7 6M14 52l6-8M26 52l-6-8" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
                <span>Head to toe</span>
              </div>
              <div>
                <svg viewBox="0 0 40 56" fill="none" aria-hidden="true">
                  <rect x="1" y="1" width="38" height="54" rx="5" stroke="currentColor" strokeWidth="1.6" opacity=".35" />
                  <path d="M20 8v40" stroke="currentColor" strokeWidth="1.6" strokeDasharray="3 4" opacity=".5" />
                  <circle cx="20" cy="18" r="5.5" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M20 24v18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                </svg>
                <span>Facing forward</span>
              </div>
              <div>
                <svg viewBox="0 0 40 56" fill="none" aria-hidden="true">
                  <rect x="1" y="1" width="38" height="54" rx="5" stroke="currentColor" strokeWidth="1.6" opacity=".35" />
                  <circle cx="20" cy="18" r="5.5" stroke="currentColor" strokeWidth="1.8" />
                  <path d="M20 24v18" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                  <path d="M6 46h28" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity=".45" />
                </svg>
                <span>Plain background</span>
              </div>
            </div>

            <p className="why">
              Your photo is used only to create this preview and is deleted right after. The store does
              not keep it.
            </p>
            {said ? <p className="refused">{said}</p> : null}

            {/* On a phone the camera comes first, because the photograph does not exist yet --
                somebody deciding about a saree is far more likely to take one than to go hunting
                through a gallery. On a laptop it is only ever the picker. */}
            {onPhone ? (
              <div className="sheetrow">
                <button type="button" className="go quiet" onClick={() => fileRef.current?.click()}>
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <rect x="3" y="5" width="18" height="15" rx="2.5" strokeLinejoin="round" />
                    <path d="m3 16 5-5 4 4 3-3 6 6" strokeLinecap="round" strokeLinejoin="round" />
                    <circle cx="9" cy="10" r="1.6" />
                  </svg>
                  Gallery
                </button>
                <button type="button" className="go" onClick={openCamera}>
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
                    <path d="M4 8h3l1.6-2.4h6.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" strokeLinejoin="round" />
                    <circle cx="12" cy="13.5" r="3.6" />
                  </svg>
                  Take a photo
                </button>
              </div>
            ) : (
              <button type="button" className="go" onClick={() => fileRef.current?.click()}>
                Choose a photograph
              </button>
            )}
          </>
        )}

        <input ref={fileRef} type="file" accept="image/jpeg,image/png,image/webp"
          onChange={choose} style={{ display: 'none' }} aria-label="Choose a photograph of yourself" />
        {/* `capture` with no value lets the device offer whichever camera suits -- a full-length
            try-on is usually somebody else holding the phone, which is the back one. Forcing the
            front camera would make that impossible. */}
        <input ref={cameraRef} type="file" accept="image/jpeg,image/png,image/webp" capture
          onChange={choose} style={{ display: 'none' }} aria-label="Take a photograph" />
      </div>
    </div>
  );
}
