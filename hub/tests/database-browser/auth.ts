// Synthetic benchmark identity only; never bundled by the app.
export const useAuth = () => ({ getAccessToken: async () => 'local-benchmark-only' });
