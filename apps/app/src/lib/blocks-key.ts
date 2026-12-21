/** Where a person's saved list of blocked people is kept on the device. Only the person's own key is ever read. */
export const BLOCKS_PREFIX = "blocks:";
export const blocksKey = (userId: string) => `${BLOCKS_PREFIX}${userId}`;
