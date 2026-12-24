// IGNORE_GROUP_MESSAGES=false volta a receber e gravar mensagens de grupo.
// Padrao: ignora grupos, para o banco (Neon free) poder dormir.
export const ignoreGroups = process.env.IGNORE_GROUP_MESSAGES !== "false";

export const isGroupJid = (jid?: string | null) => !!jid && jid.endsWith("@g.us");

export const shouldIgnoreGroup = (jid?: string | null) => ignoreGroups && isGroupJid(jid);
