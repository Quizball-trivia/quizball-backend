// The packaged Season 3 client serves only application resources on loopback.
// A local port is not an identity. Never accept cookie authentication from it.
export const NATIVE_ORIGIN = 'http://127.0.0.1:49731';
