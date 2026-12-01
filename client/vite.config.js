import { defineConfig } from 'vite';
export default defineConfig(({ mode }) => {
  const vmMode = mode === 'vm';
  return {
    server: {
      host: '0.0.0.0',
      port: vmMode ? 80 : 3000,
      strictPort: true,
      proxy: {
        '/api': vmMode ? 'http://127.0.0.1:8080' : 'http://localhost:4000',
      },
    },
  };
});
