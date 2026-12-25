// Recognise typical slips in a student's arithmetic. Only an exact numeric match names a cause.

/** Did the student work strictly left to right, ignoring operator precedence? Flat expressions only. */
export function checkArithmeticOrder(expr: string, got: number): string {
  const flat = String(expr || "").replace(/\s+/g, "");
  if (!/^-?\d+(?:\.\d+)?(?:[+\-*/]\d+(?:\.\d+)?){2,}$/.test(flat) || !/[*/]/.test(flat) || !/\d[+\-]/.test(flat)) return "";
  const tokens = flat.match(/^-?\d+(?:\.\d+)?|[+\-*/]|\d+(?:\.\d+)?/g)!;
  let value = Number(tokens[0]);
  for (let i = 1; i < tokens.length; i += 2) {
    const n = Number(tokens[i + 1]), op = tokens[i];
    value = op === "+" ? value + n : op === "-" ? value - n : op === "*" ? value * n : value / n;
  }
  return Math.abs(value - got) < 1e-9 ? "يبدو أنك نفذت العمليات من اليسار إلى اليمين. الضرب والقسمة يسبقان الجمع والطرح." : "";
}
