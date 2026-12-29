export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { observeApiIngress } = await import("./plugin-api-ingress");
    observeApiIngress();
  }
}
