import type { Metadata } from "next";
import "../src/styles.css";

export const metadata: Metadata = {
  title: "EventTicket — Live event booking",
  description: "Choose seats, book tickets, and manage live event sales.",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
