import type { GetServerSideProps } from "next";

export const getServerSideProps: GetServerSideProps = async (context) => {
  const d = typeof context.query.d === "string" ? context.query.d : null;
  const destination = d ? `/?tab=workout&d=${encodeURIComponent(d)}` : "/?tab=workout";
  return {
    redirect: {
      destination,
      permanent: false,
    },
  };
};

export default function WorkoutRedirectPage() {
  return null;
}
