export function encode(bytes) {
  if (bytes.toBase64) return bytes.toBase64();
  let binary = "";
  for (let i=0; i<bytes.length; i+=8192) binary += String.fromCharCode(...bytes.subarray(i,i+8192));
  return btoa(binary);
}
