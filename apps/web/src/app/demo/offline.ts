/** No URL, including a same-origin path, may reach a network transport in the static demo. */
export const offlineFetch: typeof fetch = () => Promise.reject(new TypeError('Static demo is offline'));
