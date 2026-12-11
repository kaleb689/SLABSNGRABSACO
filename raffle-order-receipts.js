const money = cents => "$" + (Number(cents) / 100).toFixed(2);

export function raffleReceipt(order, baseUrl) {
  const subtotal = order.subtotalCents ?? order.totalCents;
  return {
    subject: "SLABSNGRABSACO Raffle Shop receipt — " + order.id.slice(0, 8),
    text: [
      "SLABSNGRABSACO Raffle Shop receipt",
      "Order: " + order.id,
      "Paid: " + new Date(order.paidAt || order.createdAt).toISOString(),
      "Customer: " + order.email,
      "",
      ...order.lines.map(line => line.quantity + " × " + line.name + " · SKU " + line.sku +
        " · " + money(line.unitCents * line.quantity)),
      "",
      "Subtotal: " + money(subtotal),
      ...(subtotal > order.totalCents ? ["Points discount: -" + money(subtotal - order.totalCents)] : []),
      "Total paid: " + money(order.totalCents) + " USD",
      "",
      "View your order: " + baseUrl + "/target-raffle-club.html?checkout=&order=" + order.id + "#orders"
    ].join("\n")
  };
}
