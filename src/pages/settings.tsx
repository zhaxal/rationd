import type { GetServerSideProps } from "next";

export const getServerSideProps: GetServerSideProps = async () => {
  return {
    redirect: {
      destination: "/?tab=settings",
      permanent: false,
    },
  };
};

export default function SettingsRedirectPage() {
  return null;
}
