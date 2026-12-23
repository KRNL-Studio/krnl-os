/* Stand-in for @convex-dev/presence/react: three people online. */
export default function usePresence() {
  return [
    { userId: 'mrohan0000', online: true, lastDisconnected: 0 },
    { userId: 'mmaya00000', online: true, lastDisconnected: 0 },
    { userId: 'mclaude000', online: true, lastDisconnected: 0 },
  ];
}
