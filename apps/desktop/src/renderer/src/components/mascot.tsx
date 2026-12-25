import {MascotArt} from './mascot-art';

/**
 * How the mascot is shown in a given place.
 * - default: full colour.
 * - sleepy: faded, for quiet, empty places.
 * - worried: faded, for errors.
 * - thinking: hopping (see `.mascot-thinking` in theme.css), for while the agent works.
 */
export type MascotExpression = 'default' | 'sleepy' | 'worried' | 'thinking';

/** Boxy's mascot: empty states, the home page and while the agent works. `size` is the width of the space it's given. */
export function Mascot({
  size = 56,
  animated = true,
  expression = 'default',
  className = '',
}: {
  size?: number;
  animated?: boolean;
  expression?: MascotExpression;
  className?: string;
}) {
  const faded = expression === 'sleepy' || expression === 'worried';
  const px = Math.round(size * 0.75);

  const motion =
    expression === 'thinking'
      ? 'mascot-thinking'
      : animated
        ? // Bobs twice, then rests: an endless bob redraws an idle window every frame.
          'animate-[mascot-float_3.6s_ease-in-out_2]'
        : '';

  return (
    <svg
      viewBox="0 0 64 64"
      width={px}
      height={px}
      aria-hidden="true"
      className={`mascot shrink-0 ${motion} ${className}`}
      style={faded ? {opacity: 0.45} : undefined}
    >
      <MascotArt />
    </svg>
  );
}
