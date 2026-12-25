/** Addresses of pictures that can be drawn again, the ones shown last within a limit. One that is on show always stays. */
export class Recent {
  private readonly kept = new Map<string, { src: string; size: number; shown: number }>();
  private size = 0;

  /** `most` is how much they may come to in all: letters of an address with the picture in it, or bytes of a file. */
  constructor(
    private readonly most: number,
    pictures: Iterable<[key: string, src: string]> = [],
  ) {
    for (const [key, src] of pictures) this.set(key, src);
  }

  get(key: string): string | undefined {
    return this.kept.get(key)?.src;
  }

  set(key: string, src: string, size = src.length) {
    const one = this.kept.get(key) ?? { src, size: 0, shown: 0 };
    this.size += size - one.size;
    this.kept.set(key, Object.assign(one, { src, size }));
    for (const [other, { src, size, shown }] of this.kept) {
      if (this.size <= this.most) break;
      if (shown || other === key) continue;
      this.kept.delete(other);
      this.size -= size;
      // The file of a picture stays in memory for as long as it has an address.
      if (src.startsWith('blob:')) URL.revokeObjectURL(src);
    }
  }

  /** It is on show until the function this gives back is called. */
  show(key: string): (() => void) | undefined {
    const one = this.kept.get(key);
    if (!one) return;
    one.shown++;
    return () => {
      one.shown--;
      if (this.kept.get(key) !== one) return;
      this.kept.delete(key);
      this.kept.set(key, one);
    };
  }

  /** All of them, the one shown longest ago first. */
  list(): [key: string, src: string][] {
    return [...this.kept].map(([key, { src }]) => [key, src]);
  }
}
