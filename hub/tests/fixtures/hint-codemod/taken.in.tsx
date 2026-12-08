import { Hint } from './local-hint';

export function Odd({ go }: { go: () => void }) {
  return <Button title="Go" onClick={go} />;
}
