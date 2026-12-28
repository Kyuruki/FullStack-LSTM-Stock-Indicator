/** onKeyDown handler: holding Enter down counts as one press, since the focus stays on a button. */
export function ignoreHeldEnter(e) {
  if (e.key === 'Enter' && e.repeat) e.preventDefault()
}
