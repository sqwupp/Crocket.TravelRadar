const TOKEN_KEY = 'skytrace-token';
const API_BASE_URL =
  import.meta.env.MODE === 'vm' ? 'http://192.168.145.6:19003' : '';
export function getToken() {
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(token) {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}
export async function api(path, options = {}) {
  const token = getToken();
  const response = await fetch(`${API_BASE_URL}/api${path}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || `Ошибка сервера: ${response.status}`);
  return data;
}
export const fmt = (v, unit = '') =>
  v == null || !Number.isFinite(Number(v))
    ? 'Нет данных'
    : `${Math.round(Number(v)).toLocaleString('ru-RU')}${unit}`;
export const mpsToKmh = (v) => (v == null ? null : v * 3.6);
