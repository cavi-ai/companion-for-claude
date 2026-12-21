// The build embeds the gzipped worker as Z85 text with its unpadded byte length.
declare module "*.gz" {
  export const byteLength: number;
  const content: string;
  export default content;
}
