import type { GetServerSideProps } from "next";

export const getServerSideProps: GetServerSideProps = async () => {
  return {
    redirect: {
      destination: "/?tab=ai",
      permanent: false,
    },
  };
};

export default function AiRedirectPage() {
  return null;
}
