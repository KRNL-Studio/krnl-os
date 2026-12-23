/** The browser gives a field the height of its words (`field-sizing-content`). Where it cannot, the field measures itself. */
export const SIZED = typeof CSS !== 'undefined' && !!CSS.supports?.('field-sizing', 'content');
