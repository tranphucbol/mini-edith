/**
 * Evaluates the small expressions a drawing's template carries, such as `20+i*9` or `i%2===0?"#111":"#222"`.
 *
 * Only this subset exists: numbers, strings, template strings, `true`/`false`/`null`, arrays, names,
 * array indexing, arithmetic, comparison, `!`, `&&`, `||`, and the ternary. There is no property access,
 * call, or assignment to express, names resolve through the caller's lookup only, and nothing reaches
 * `eval` or `Function`. Anything else throws, with a message that completes "a drawing (…)". See decision 024.
 */

export type TemplateValue = number | string | boolean | null | readonly TemplateValue[];

export interface TemplateScope {
  /** The value of a name, or undefined when the drawing has no such name. */
  lookup(name: string): TemplateValue | undefined;
  budget: Budget;
}

/** What all of one answer's drawings together may cost, so many small ones add up like a large one. */
export class Budget {
  private work = 1_000_000;
  private output = 1024 * 1024;

  /** Charges evaluated steps and handled characters. */
  spend(amount: number): void {
    this.work -= amount;
    if (this.work < 0) throw new Error("the answer takes too much work to draw");
  }

  /** Charges characters written to a file. */
  write(length: number): void {
    this.output -= length;
    if (this.output < 0) throw new Error("the answer's drawings are too large");
  }
}

export type TemplateExpression = (scope: TemplateScope) => TemplateValue;

const maxDepth = 32;

const numberPattern = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/iuy;
const namePattern = /[A-Za-z_$][\w$]*/uy;
const escapes: Readonly<Record<string, string>> = {
  n: "\n",
  t: "\t",
  "\\": "\\",
  '"': '"',
  "'": "'",
  "`": "`",
  $: "$",
};

/** Binary operators, loosest first; `&&` and `||` sit above these. */
const binaryLevels: readonly (readonly string[])[] = [
  ["===", "!=="],
  ["<=", ">=", "<", ">"],
  ["+", "-"],
  ["*", "/", "%"],
];

export function parseTemplateExpression(source: string): TemplateExpression {
  const expression = new Parser(source).parse();
  // There are no loops inside an expression, so its length bounds its steps; only strings can grow beyond it.
  return (scope) => {
    scope.budget.spend(source.length);
    return expression(scope);
  };
}

class Parser {
  private at = 0;
  private depth = 0;

  constructor(private readonly source: string) {}

  parse(): TemplateExpression {
    const expression = this.ternary();
    this.space();
    if (this.at < this.source.length) this.refuse();
    return expression;
  }

  private refuse(): never {
    const shown = this.source.replace(/[\s[\]]+/gu, " ").trim();
    throw new Error(
      `it uses an expression mini-edith does not evaluate, ${shown.length > 40 ? `${shown.slice(0, 40)}…` : shown}`,
    );
  }

  private space(): void {
    while (/\s/u.test(this.source[this.at] ?? "")) this.at += 1;
  }

  private take(token: string): boolean {
    this.space();
    if (!this.source.startsWith(token, this.at)) return false;
    this.at += token.length;
    return true;
  }

  private expect(token: string): void {
    if (!this.take(token)) this.refuse();
  }

  private match(pattern: RegExp): string | undefined {
    pattern.lastIndex = this.at;
    const found = pattern.exec(this.source)?.[0];
    this.at += found?.length ?? 0;
    return found;
  }

  private ternary(): TemplateExpression {
    if (++this.depth > maxDepth) this.refuse();
    const condition = this.or();
    let expression = condition;
    if (this.take("?")) {
      const whenTrue = this.ternary();
      this.expect(":");
      const whenFalse = this.ternary();
      expression = (scope) => (condition(scope) ? whenTrue(scope) : whenFalse(scope));
    }
    this.depth -= 1;
    return expression;
  }

  private or(): TemplateExpression {
    let left = this.and();
    while (this.take("||")) {
      const [first, second] = [left, this.and()];
      left = (scope) => first(scope) || second(scope);
    }
    return left;
  }

  private and(): TemplateExpression {
    let left = this.binary(0);
    while (this.take("&&")) {
      const [first, second] = [left, this.binary(0)];
      left = (scope) => first(scope) && second(scope);
    }
    return left;
  }

  private binary(level: number): TemplateExpression {
    const operators = binaryLevels[level];
    if (!operators) return this.unary();
    let left = this.binary(level + 1);
    for (;;) {
      const operator = operators.find((each) => this.take(each));
      if (!operator) return left;
      const [first, second] = [left, this.binary(level + 1)];
      left = (scope) => {
        const values = [first(scope), second(scope)] as const;
        for (const value of values) if (typeof value === "string") scope.budget.spend(value.length);
        return this.apply(operator, ...values);
      };
    }
  }

  private apply(operator: string, left: TemplateValue, right: TemplateValue): TemplateValue {
    if (Array.isArray(left) || Array.isArray(right)) return this.refuse();
    if (operator === "===") return left === right;
    if (operator === "!==") return left !== right;
    if (operator === "+" && (typeof left === "string" || typeof right === "string"))
      return String(left) + String(right);
    if (typeof left !== "number" || typeof right !== "number") return this.refuse();
    switch (operator) {
      case "<":
        return left < right;
      case ">":
        return left > right;
      case "<=":
        return left <= right;
      case ">=":
        return left >= right;
    }
    const result =
      operator === "+"
        ? left + right
        : operator === "-"
          ? left - right
          : operator === "*"
            ? left * right
            : operator === "/"
              ? left / right
              : left % right;
    return Number.isFinite(result) ? result : this.refuse();
  }

  private unary(): TemplateExpression {
    this.space();
    const operator = ["!", "-", "+"].find((each) => this.source[this.at] === each);
    if (!operator) return this.postfix();
    this.at += 1;
    if (++this.depth > maxDepth) this.refuse();
    const operand = this.unary();
    this.depth -= 1;
    return (scope) => {
      const value = operand(scope);
      if (operator === "!") return !value;
      if (typeof value !== "number") return this.refuse();
      return operator === "-" ? -value : value;
    };
  }

  private postfix(): TemplateExpression {
    let target = this.primary();
    while (this.take("[")) {
      const [array, index] = [target, this.ternary()];
      this.expect("]");
      target = (scope) => {
        const [list, position] = [array(scope), index(scope)];
        // Arrays by number only, so neither `length` nor `__proto__` is reachable by indexing.
        if (!Array.isArray(list) || typeof position !== "number") return this.refuse();
        return (list as readonly (TemplateValue | undefined)[])[position] ?? this.refuse();
      };
    }
    return target;
  }

  private primary(): TemplateExpression {
    this.space();
    if (this.take("(")) {
      const inner = this.ternary();
      this.expect(")");
      return inner;
    }
    if (this.take("[")) return this.array();
    const char = this.source[this.at];
    if (char === '"' || char === "'") return this.string(char);
    if (char === "`") return this.template();
    const number = this.match(numberPattern);
    if (number !== undefined) {
      const value = Number(number);
      return Number.isFinite(value) ? () => value : this.refuse();
    }
    const name = this.match(namePattern);
    if (name === undefined) return this.refuse();
    if (name === "true" || name === "false") return () => name === "true";
    if (name === "null") return () => null;
    return (scope) => {
      const value = scope.lookup(name);
      if (value === undefined) throw new Error(`it depends on ${name.slice(0, 30)}, whose value is not known`);
      return value;
    };
  }

  private array(): TemplateExpression {
    const items: TemplateExpression[] = [];
    while (!this.take("]")) {
      items.push(this.ternary());
      if (this.take("]")) break;
      this.expect(",");
    }
    return (scope) => items.map((item) => item(scope));
  }

  /** One character of a quoted string, escapes resolved. */
  private character(): string {
    const char = this.source[this.at];
    if (char === undefined) return this.refuse();
    this.at += 1;
    if (char !== "\\") return char;
    const escaped = escapes[this.source[this.at] ?? ""] as string | undefined;
    this.at += 1;
    return escaped ?? this.refuse();
  }

  private string(quote: string): TemplateExpression {
    this.at += 1;
    let value = "";
    while (this.source[this.at] !== quote) value += this.character();
    this.at += 1;
    return () => value;
  }

  private template(): TemplateExpression {
    this.at += 1;
    const parts: TemplateExpression[] = [];
    let literal = "";
    const flush = (): void => {
      const value = literal;
      if (value) parts.push(() => value);
      literal = "";
    };
    while (this.source[this.at] !== "`") {
      if (this.source.startsWith("${", this.at)) {
        flush();
        this.at += 2;
        parts.push(this.ternary());
        this.expect("}");
      } else literal += this.character();
    }
    this.at += 1;
    flush();
    return (scope) =>
      parts.reduce<string>((text, part) => {
        const value = part(scope);
        if (Array.isArray(value)) return this.refuse();
        const added = String(value);
        scope.budget.spend(added.length);
        return text + added;
      }, "");
  }
}
