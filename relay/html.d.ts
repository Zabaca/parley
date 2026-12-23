// An HTML file of the relay's is a string: Wrangler and Bun both bundle it as text.
declare module '*.html' {
  const text: string
  export default text
}
