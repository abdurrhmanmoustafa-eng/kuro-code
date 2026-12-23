import React from 'react';

// The Kuro Code mark: a closed brush circle. The ring is the space between two offset circles, so it is
// heavy toward the lower left and thins to a hairline at the upper right. It has no gap, so it never
// reads as a loading spinner. scripts/make-icon.js draws the app icon from the same geometry.
export function ensoPath({ cx = 50, cy = 50, R = 36, r = 24.5, dx = 5, dy = -5 } = {}) {
  const ix = cx + dx;
  const iy = cy + dy;
  const circle = (x, y, rr, sweep) => `M${x - rr} ${y}a${rr} ${rr} 0 1 ${sweep} ${2 * rr} 0a${rr} ${rr} 0 1 ${sweep} ${-2 * rr} 0Z`;
  return circle(cx, cy, R, 0) + circle(ix, iy, r, 1);
}

const PATH = ensoPath();

export default function Logo({ size = 18, color = 'currentColor', className }) {
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 100 100" aria-hidden="true">
      <path d={PATH} fill={color} fillRule="evenodd" />
    </svg>
  );
}

export function Wordmark({ size = 18 }) {
  return (
    <span className="wordmark">
      <Logo size={size} />
      <span>
        Kuro <span className="wm-sub">Code</span>
      </span>
    </span>
  );
}
