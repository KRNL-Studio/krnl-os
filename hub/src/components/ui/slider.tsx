import './slider.css';

/** The browser's own slider in the theme's colour. It answers at every step, so what it sets shows while it moves. */
export function Slider({
  value,
  onValueChange,
  min,
  max,
  says,
  ...rest
}: {
  'value': number;
  'onValueChange': (value: number) => void;
  'min': number;
  'max': number;
  /** The value in words, for a screen reader. */
  'says': string;
  'aria-label': string;
}) {
  return (
    <input
      type="range"
      data-slot="slider"
      className="slider"
      min={min}
      max={max}
      value={value}
      aria-valuetext={says}
      onChange={(e) => onValueChange(e.target.valueAsNumber)}
      {...rest}
    />
  );
}
