// What the user is looking at outside the workbook, for the assistant's per-turn context.
let current = '';
export const setPageContext = (s: string) => { current = s; };
export const getPageContext = () => current;
