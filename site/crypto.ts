// Stands in for node:crypto in the browser. The page compares keys only with each other,
// so the text that would be hashed does as well as its hash.
export const createHash = () => {
  let text = "";
  const hash = {
    update(part: string) {
      text += part;
      return hash;
    },
    digest: () => text,
  };
  return hash;
};
