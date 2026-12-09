/** Where the standalone server listens: this machine only, unless MOGOBASE_HOST names another address (`0.0.0.0`: every one). */
export const devHost = () => process.env.MOGOBASE_HOST || "127.0.0.1"
