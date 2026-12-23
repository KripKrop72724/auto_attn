/** Capitals, spaces and dashes do not matter: "LF-ZONE-BWP-02" is "lfzonebwp02". */
export const bare = (value?: string | null) => (value || '').toLowerCase().replace(/[\s_\-:·&]+/g, '')
