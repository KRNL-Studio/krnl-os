/** Plays an animation, and lets go of it once it is over. Safari and the Mac app keep one that script has made, and what it moved, for as
 *  long as it has a timeline. `element.animate` anywhere else fails lint. */
export function animate(element: Element, frames: Keyframe[], options: KeyframeAnimationOptions): Animation {
  const animation = element.animate(frames, options);
  // A browser that lets nobody set it would throw here.
  const letGo = () => void Reflect.set(animation, 'timeline', null);
  animation.addEventListener('finish', letGo);
  animation.addEventListener('cancel', letGo);
  return animation;
}
