import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api } from '../api.js';
import { ChevronLeft, ChevronRight, X } from '../icons.js';

// Every image in a chat item: a tool's own, then those its subagents looked at, or a message's attachments.
export function imagesOf(item) {
  if (item.kind === 'user') return (item.attachments || []).filter((a) => a.kind === 'image' && a.preview);
  if (item.kind !== 'tool') return [];
  return [...(item.images || []), ...(item.children || []).flatMap(imagesOf)];
}

// The full image: attachments carry it, the rest is fetched from the app when it is needed.
function useFull(img, sessionId, wanted) {
  const [got, setGot] = useState(null); // { img, src }
  const own = img.preview || img.src;
  useEffect(() => {
    if (own || !wanted) return undefined;
    let live = true;
    api
      .invoke('images:get', sessionId, img.id)
      .catch(() => null)
      .then((src) => live && setGot({ img, src }));
    return () => {
      live = false;
    };
  }, [img, own, sessionId, wanted]);
  if (own) return { src: own };
  return got && got.img === img ? { src: got.src, missing: !got.src } : { src: null };
}

function Thumb({ img, sessionId, onOpen }) {
  const { src } = useFull(img, sessionId, !img.thumb);
  const name = img.name || 'image';
  return (
    <button
      className="thumb"
      title={name}
      aria-label={`Open ${name}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(img);
      }}
    >
      {(img.thumb || src) && <img src={img.thumb || src} alt="" draggable={false} />}
    </button>
  );
}

const SHOWN = 3;

// The latest images as small previews at the end of a line, with "+4" for the ones before them.
export function Thumbs({ images, sessionId, onOpen }) {
  if (!images.length || !onOpen) return null;
  const more = images.length - SHOWN;
  return (
    <span className="thumbs">
      {more > 0 && (
        <button
          className="thumb-more"
          aria-label={`Open ${more} more image${more === 1 ? '' : 's'}`}
          onClick={(e) => {
            e.stopPropagation();
            onOpen(images[0]);
          }}
        >
          +{more}
        </button>
      )}
      {images.slice(-SHOWN).map((img, i) => (
        <Thumb key={`${img.id || img.name}-${i}`} img={img} sessionId={sessionId} onOpen={onOpen} />
      ))}
    </span>
  );
}

// One image over the whole window, with arrows through every image in the chat.
export function Lightbox({ images, image, sessionId, onShow, onClose }) {
  const ref = useRef(null);
  const at = images.indexOf(image);
  const { src, missing } = useFull(image, sessionId, true);
  const nav = useRef(null);
  nav.current = (step) => {
    const next = images[at + step];
    if (next) onShow(next);
  };
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const before = document.activeElement;
    ref.current.focus();
    // Caught before anything else sees them: Escape in the message box would stop the agent.
    const onKey = (e) => {
      if (e.key === 'Escape') close.current();
      else if (e.key === 'ArrowLeft') nav.current(-1);
      else if (e.key === 'ArrowRight') nav.current(1);
      else if (e.key === 'Tab') {
        const stops = [...ref.current.querySelectorAll('button:not(:disabled)')];
        const i = stops.indexOf(document.activeElement);
        stops[(i + (e.shiftKey ? -1 : 1) + stops.length) % stops.length].focus();
      } else return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      if (before && before.focus) before.focus();
    };
  }, []);

  const name = image.name || 'Image';
  return createPortal(
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={name} tabIndex={-1} ref={ref} onClick={(e) => !e.target.closest('button, img') && onClose()}>
      <button className="lb-btn lb-close" title="Close (Esc)" aria-label="Close" onClick={onClose}>
        <X size={18} />
      </button>
      <div className="lb-stage">
        {src || image.thumb ? <img className={src ? '' : 'small'} src={src || image.thumb} alt={name} draggable={false} /> : null}
      </div>
      <div className="lb-foot">
        <div className="lb-name">{missing ? `${name} (the full-size image is not on this computer)` : name}</div>
        <div className="lb-nav">
          <button className="lb-btn" title="Previous" aria-label="Previous image" disabled={at <= 0} onClick={() => nav.current(-1)}>
            <ChevronLeft size={18} />
          </button>
          <span className="tabular" aria-live="polite">
            {at + 1} of {images.length}
          </span>
          <button className="lb-btn" title="Next" aria-label="Next image" disabled={at >= images.length - 1} onClick={() => nav.current(1)}>
            <ChevronRight size={18} />
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
