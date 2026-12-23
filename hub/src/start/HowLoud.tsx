import { SegmentedControl } from '@/components/ui/segmented';
import { useTheme } from '@/lib/theme';
import { ART } from '@/world/ArtPicture';

/** How much art the app shows. It changes at once. */
export function HowLoud() {
  const { art, setArt } = useTheme();
  return (
    <div className="how-loud">
      <p>How much art do you want? You can change it any time.</p>
      <SegmentedControl
        aria-label="How much art"
        value={art.print}
        onValueChange={(print) => setArt({ print })}
        items={ART}
        className="pictures"
      />
    </div>
  );
}
