export const RETURN_PROMISE = "늦어도 반하리는 꼭 갈게.";

export function composeInvitationCaption(text: string): { readonly body: string; readonly main: string } {
  const lines = text.replaceAll(RETURN_PROMISE, "").split(/\r?\n/).map(line => line.trim());
  const body = lines.filter(Boolean).join(" ");
  return { body, main: body ? `${lines.join("\n").trim()}\n${RETURN_PROMISE}` : RETURN_PROMISE };
}
