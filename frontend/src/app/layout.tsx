import type { Metadata } from 'next';
import { IdentityProvider } from '@/context/IdentityContext';
import { ThemeProvider } from '@/context/ThemeContext';
import './globals.css';

export const metadata: Metadata = {
  title: 'OpsMemory | SRE Incident Intelligence Platform',
  description: 'AI-powered incident investigation, persistent memory, and SRE copilot platform',
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" className="dark" suppressHydrationWarning>
      <body>
        <ThemeProvider>
          <IdentityProvider>{children}</IdentityProvider>
        </ThemeProvider>
      </body>
    </html>
  );
}
