/** Stops Pi 1.11.0+ catalog refreshes and waits for in-flight credential writes. */
export async function closeDecisionRuntime(
  runtime: { readonly dispose?: () => Promise<void> } | undefined,
): Promise<void> {
  await runtime?.dispose?.();
}
