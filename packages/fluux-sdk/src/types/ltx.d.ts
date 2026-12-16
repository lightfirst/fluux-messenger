// Type declaration for ltx module (used in xml-parsing tests and the
// in-band registration utility)
declare module 'ltx' {
  export type Node = string | Element

  export function parse(xml: string): Element
  /** Deep copy of an element and its children, detached from any parent. */
  export function clone<T>(el: T): T

  export class Element {
    name: string
    attrs: Record<string, string>
    children: Node[]

    constructor(name: string, attrs?: Record<string, string>, children?: Node[])

    /** Append a child element and return the child (for chaining). */
    c(name: string, attrs?: Record<string, string>): Element
    /** Append an existing element as a child and return it. */
    cnode(node: Element): Element
    /** Append a text node and return this element. */
    t(text: string): Element
    /** Return the parent element. */
    up(): Element

    getChild(name: string, xmlns?: string): Element | undefined
    getChildren(name: string, xmlns?: string): Element[]
    getChildText(name: string): string | null
    getText(): string
    text(): string
    is(name: string): boolean
    toString(): string
  }
}
