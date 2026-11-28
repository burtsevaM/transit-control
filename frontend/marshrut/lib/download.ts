export function download(
  name: string,
  data: string,
  type = "application/json",
) {
  const url = URL.createObjectURL(
    new Blob([data], { type: type + ";charset=utf-8" }),
  );
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
