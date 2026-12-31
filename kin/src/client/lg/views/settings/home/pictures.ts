/** A picture for a style: in a custom property a relative address would be read from where the stylesheet lies. */
export const picture = (address: string): string => `url("${new URL(address, document.baseURI).href}")`
