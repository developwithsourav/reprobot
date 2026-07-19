import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "ReproBot — verified bug reproductions",
  description: "Turn GitHub issue reports into verified, minimal reproductions."
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
